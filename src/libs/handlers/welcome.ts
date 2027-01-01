import {getLastFocusedNormalWindow} from "src/libs/handlers/browserWindow";

const extensionUrl = chrome.runtime.getURL("frontend.html");

// Several events fire at once when a window opens, so checks must not overlap
let queue: Promise<unknown> = Promise.resolve();

function enqueue(task: () => Promise<void>): Promise<void> {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
}

// pendingUrl covers tabs that are still loading, which a url query would miss
function isExtensionTab(tab: chrome.tabs.Tab): boolean {
    return !!tab.pinned && !!(tab.pendingUrl || tab.url)?.startsWith(extensionUrl);
}

/** Keeps only the newest extension tab in the window and returns whether one exists. */
async function removeDuplicates(windowId: number): Promise<boolean> {
    const tabs = (await chrome.tabs.query({windowId, pinned: true}))
        .filter(isExtensionTab)
        .sort((a, b) => a.id! - b.id!);
    const newest = tabs.pop();
    if (newest && tabs.length > 0) {
        if (tabs.some((t) => t.active)) {
            await chrome.tabs.update(newest.id!, {active: true});
        }
        await chrome.tabs.remove(tabs.map((t) => t.id!));
    }
    return !!newest;
}

export function openWelcomePage(windowId?: number): Promise<void> {
    return enqueue(async () => {
        const id = windowId ?? (await getLastFocusedNormalWindow())?.id;
        if (!id) return;
        if (!(await removeDuplicates(id))) {
            await chrome.tabs.create({
                windowId: id,
                url: "frontend.html",
                active: true,
                pinned: true,
                index: 0,
            });
        }
    });
}

/** Catches duplicates that appear later, such as tabs brought back by session restore. */
export function watchDuplicateTabs() {
    chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
        if ((changeInfo.status || changeInfo.pinned) && isExtensionTab(tab)) {
            enqueue(async () => {
                await removeDuplicates(tab.windowId);
            }).catch((e) => console.error(e));
        }
    });
}
