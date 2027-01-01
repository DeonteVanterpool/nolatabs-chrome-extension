import {Tab} from "src/models/git";

export async function clearUnpinnedTabs(windowId: number): Promise<void> {
    if (windowId <= 0) {
        console.warn("[clearUnpinnedTabs] Invalid window ID:", windowId, "- skipping browser operations");
        return;
    }
    let tabs = await chrome.tabs.query({windowId, pinned: false});
    const tabIds = tabs.map((t) => t.id).filter((id) => id !== undefined);

    if (tabIds.length > 0) {
        await chrome.tabs.remove(tabIds);
    }
}

// TODO: create tabs / sync between tab states based on diffs/delta changes for more efficiency
/** Creates new tabs with the given urls. The tabs will be created in the current window and will be inactive. */
export async function createTabs(windowId: number, urls: string[]): Promise<void> {
    if (windowId <= 0) {
        console.warn("[createTabs] Invalid window ID:", windowId, "- skipping browser operations");
        return;
    }
    for (const url of urls) {
        await chrome.tabs.create({ url, active: false, windowId });
    }
}

/** Returns all unpinned tabs in the current window. */
export async function getUnpinnedTabs(windowId: number): Promise<Tab[]> {
    if (windowId <= 0) {
        console.warn("[getUnpinnedTabs] Invalid window ID:", windowId, "- skipping browser operations");
        return [];
    }

    let tabs: Tab[] = (await chrome.tabs.query({windowId, pinned: false})).map((tab) => {
        if (!tab.url) {
            return null;
        }
        return {url: tab.url!, title: tab.title ? tab.title : "", favicon: tab.favIconUrl ? tab.favIconUrl : "", pinned: tab.pinned};
    }).filter((tab) => !!tab) as Tab[];

    return tabs;
}

/** Adds all unpinned tabs in the current window to a tab group with the given title. If a tab group with the given title already exists, the tabs will be added to that group. Otherwise, a new tab group will be created. */
export async function addAllTabsToGroup(windowId: number, title: string): Promise<void> {
    if (windowId <= 0) {
        console.warn("[addAllTabsToGroup] Invalid window ID:", windowId, "- skipping browser operations");
        return;
    }
    let tabs = await chrome.tabs.query({windowId, pinned: false});
    let tabIds = tabs.map((t) => t.id!).filter((id) => !!id) as number[];
    let group = (await chrome.tabGroups.query({title: title}));
    let groupPresent = group.length > 0;
    let groupId = groupPresent ? group[0].id : await chrome.tabs.group({tabIds: tabIds}); // create new group if not present

    await chrome.tabs.group({tabIds: tabIds, groupId: groupId});

    if (!groupPresent) {
        await chrome.tabGroups.update(groupId, {title: title});
    }
}

/**
 * Gets the last focused normal browser window. Safe to call from a service worker,
 * unlike chrome.windows.getCurrent() which has no well-defined result there.
 */
export async function getLastFocusedNormalWindow(): Promise<chrome.windows.Window | undefined> {
    try {
        const window = await chrome.windows.getLastFocused({windowTypes: ["normal"]});
        return window?.type === "normal" ? window : undefined;
    } catch {
        return undefined;
    }
}

export async function getWindowById(windowId: number): Promise<chrome.windows.Window | undefined> {
    if (!Number.isInteger(windowId) || windowId <= 0) return undefined;
    try {
        const window = await chrome.windows.get(windowId);
        return window?.type === "normal" ? window : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Closes another live normal window. Returns false if it no longer exists, is not a
 * normal window, or belongs to a different browser session than the persisted binding.
 */
export async function closeWindow(windowId: number, expectedSessionId?: string): Promise<boolean> {
    if (!Number.isInteger(windowId) || windowId <= 0) return false;
    const window = await getWindowById(windowId);
    if (!window) return false;
    if (expectedSessionId !== undefined && window.sessionId !== expectedSessionId) return false;
    try {
        await chrome.windows.remove(windowId);
        return true;
    } catch {
        return false;
    }
}

