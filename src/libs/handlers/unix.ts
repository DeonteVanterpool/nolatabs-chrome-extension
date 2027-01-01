import {Commit} from 'src/models/git';
import * as git from 'src/libs/logic/git';
import {CommitHashInput} from 'src/libs/logic/git';
import {Repository} from 'src/models/git';
import * as state from 'src/libs/db/state';
import * as db from 'src/libs/db/storage';
import {Result, Unit} from 'true-myth';
import {err, ok} from 'true-myth/result';
import {createCommit, defaultCommitGraph, buildSnapshot} from 'src/libs/logic/git';
import * as browserWindow from 'src/libs/handlers/browserWindow';
import {commitCurrentWindow} from './commit';
import * as crypto from './cryptography';

// match any string
const stringRegex = /.+/;
const repoNameRegex = /^[\w.\-/]+$/

export interface WindowContext {
    windowId: number;
    sessionId: string | null;
}

function validContext(context: WindowContext): Result<WindowContext, string> {
    if (!context || !Number.isInteger(context.windowId) || context.windowId <= 0) {
        return err("No active browser window.");
    }
    return ok(context);
}

// COMMANDS:
/** Creates a new commit with the given author, message, and tabs, and updates the branch pointer to point to the new commit.
* args: [message: string] */
export async function handleCommit(args: string[], context: WindowContext): Promise<Result<Commit, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for commit command. Expected at least 1 arguments: commit <message>");
    }
    if (!stringRegex.test(args[0])) {
        return err("Invalid commit message. Message must be a non-empty string.");
    }

    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const result = await commitCurrentWindow(args[0], false, ctx.value.windowId);
    if (result.isErr) {
        return err(result.error);
    }
    if (!result.value) {
        return err("No changes to commit");
    }
    return ok(result.value);
}

export async function handleInit(args: string[], context: WindowContext): Promise<Result<Unit, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for init command. Expected at least 1 arguments: init <repoName>");
    }
    if (!repoNameRegex.test(args[0])) {
        return err("Invalid repo name. Message must contain only alpha numeric characters and hyphens");
    }

    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    return await init(args[0], ctx.value);
}

export async function init(repoName: string, context: WindowContext): Promise<Result<Unit, string>> {
    const me = await db.fetchMe();
    const repoId = crypto.uuid()
    const branchId = crypto.uuid()

    const repo = git.createRepository(repoId, repoName, me.id);
    const branch = git.createBranch(branchId, "main", repoId)

    await db.createRepository(repo);
    await db.upsertBranch(branch.id, repoId, branch.name, branch.tipHash);

    const attached = await attachRepoToWindow(context, repoId, branchId);
    if (attached.isErr) {
        return err(attached.error);
    }
    return ok();
}

export async function handleMerge(args: string[], context: WindowContext): Promise<Result<Unit, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for merge command. Expected at least 1 arguments: merge <branchName>");
    }
    if (!stringRegex.test(args[0])) {
        return err("Invalid branch name. Message must be a non-empty string.");
    }

    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const branchName = args[0]

    const mergeResult = await merge(branchName, ctx.value);
    if (mergeResult.isErr) {
        return mergeResult;
    }

    const binding = await state.fetchStateForWindow(ctx.value.windowId);
    if (!binding) {
        return err("No repository open in this window.");
    }
    const branchResult = await db.fetchBranchById(binding.branchId);
    if (branchResult.isErr) {
        return err(branchResult.error);
    }
    return await checkout(branchResult.value.name, ctx.value);
}

export async function merge(branchName: string, context: WindowContext): Promise<Result<Unit, string>> {
    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const binding = await state.fetchStateForWindow(ctx.value.windowId);
    if (!binding) {
        return err("No repository open in this window.");
    }
    const repoId = binding.repoId;

    const branchIdRes = await db.fetchBranchIdByName(repoId, branchName);
    if (branchIdRes.isErr) {
        return err(branchIdRes.error);
    }
    const branchId = branchIdRes.value;
    console.log("merging branch: ", branchName, "branchId: ", branchId, "repoId: ", repoId)

    const currentlyOpenedBranchId = binding.branchId;
    const currentlyOpenedBranchTipRes = await db.readBranchTip(currentlyOpenedBranchId);
    if (currentlyOpenedBranchTipRes.isErr) {
        return err(currentlyOpenedBranchTipRes.error);
    }
    const currentlyOpenedBranchTip = currentlyOpenedBranchTipRes.value;

    const branchToMergeTipRes = await db.readBranchTip(branchId);
    if (branchToMergeTipRes.isErr) {
        return err(branchToMergeTipRes.error);
    }
    const branchToMergeTip = branchToMergeTipRes.value;

    if (!currentlyOpenedBranchTip || !branchToMergeTip) {
        return err("Cannot merge branches with no commits");
    }

    const commitGraph = defaultCommitGraph(await db.readCommits(repoId));

    const snapshotReader = (hash: string) => buildSnapshot(commitGraph, hash)
    const currentlyOpenedBranchSnapshot = snapshotReader(currentlyOpenedBranchTip);
    const branchToMergeSnapshot = snapshotReader(branchToMergeTip);

    const mergedTabs = [...new Set([...currentlyOpenedBranchSnapshot, ...branchToMergeSnapshot])];

    console.log("merged tabs:", mergedTabs)

    const timestamp = new Date();
    const me = await db.fetchMe();
    const message = `Merge branch '${branchName}' into '${(await db.fetchBranchById(currentlyOpenedBranchId)).map(b => b.name).unwrapOr("unknown") ?? "unknown"}'`;

    const parents = [currentlyOpenedBranchTip, branchToMergeTip];
    console.log("parents", parents)

    const hashInput = new CommitHashInput(me.id, message, timestamp, mergedTabs, parents);
    console.log("hash: ", hashInput.stringify())
    const hash = await crypto.sha2Hash(crypto.encode(hashInput.stringify()) as Uint8Array<ArrayBuffer>);

    const branch = await db.fetchBranchById(currentlyOpenedBranchId);
    if (branch.isErr) {
        return err(branch.error)
    }
    // create the commit
    const newCommit = createCommit(crypto.decode(hash), me.id, timestamp, message, {additions: [], deletions: []}, parents, branch.value.name);

    console.log("commit", newCommit);

    // update storage
    await db.saveCommitAndUpdateBranch(repoId, newCommit, currentlyOpenedBranchId);

    return ok();
}

/** Opens a repository in the given window, closing any other window that currently holds it. */
export async function handleOpenRepo(repoId: string, context: WindowContext): Promise<Result<Unit, string>> {
    if (!repoId || repoId.trim() === "") {
        return err("Repository ID must not be empty.");
    }
    return await edit(repoId, context);
}

/** command to change directory into a repo
* args: [repoName: string] **/
export async function handleEdit(args: string[], context: WindowContext): Promise<Result<Unit, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for edit command. Expected at least 1 arguments: edit <repoName>");
    }

    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const repoName: string = args[0];
    const repoId = await db.fetchRepositoryIdByName(repoName);
    if (repoId.isErr) {
        return err(repoId.error);
    }

    return await edit(repoId.value, ctx.value);
}

/** command to remove a repository
 * args: [repoName: string] **/
export async function handleRm(args: string[]): Promise<Result<Unit, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for rm command. Expected at least 1 arguments: rm <repoName>");
    }

    const repoName = args[0];
    const repoId = await db.fetchRepositoryIdByName(repoName);
    if (repoId.isErr) {
        return err(repoId.error);
    }

    const binding = await state.fetchBindingForRepo(repoId.value);
    await state.deleteRepository(repoId.value);
    await db.deleteRepository(repoId.value);

    if (binding) {
        await browserWindow.clearUnpinnedTabs(binding.windowId);
    }

    return ok()
}

/** command to move/rename a repository
 * args: [repoName: string] **/
export async function handleMv(args: string[]): Promise<Result<Unit, string>> {
    // input validation
    if (args.length < 2 || args[0].trim() === "") {
        return err("Not enough arguments provided for mv command. Expected at least 2 arguments: mv <repoName> <newName>");
    }

    const repoName = args[0];
    const newName = args[1];

    const repoId = await db.fetchRepositoryIdByName(repoName);
    if (repoId.isErr) {
        return err(repoId.error);
    }

    await db.renameRepository(repoId.value, newName);

    return ok()
}

/** command to create a new repository
 * args: [repoName: string] **/
export async function handleTouch(args: string[]): Promise<Result<string, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for touch command. Expected at least 1 arguments: touch <repoName>");
    }
    if (!repoNameRegex.test(args[0])) {
        return err("Invalid repo name. Message must contain only alpha numeric characters and hyphens");
    }

    return await touch(args[0]);
}

export async function handleBranch(args: string[], context: WindowContext): Promise<Result<string, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for branch command. Expected at least 1 arguments: branch <branchName>");
    }
    if (!stringRegex.test(args[0])) {
        return err("Invalid branch name. Message must be a non-empty string.");
    }

    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    return await branch(args[0], ctx.value);
}

export async function branch(branchName: string, context: WindowContext): Promise<Result<string, string>> {
    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const binding = await state.fetchStateForWindow(ctx.value.windowId);
    if (!binding) {
        return err("No repository open in this window.");
    }
    const repoId = binding.repoId;

    const branchId = crypto.uuid()
    const branch = git.createBranch(branchId, branchName, repoId)

    const currentlyOpenedBranchTipRes = await db.readBranchTip(binding.branchId);
    let currentlyOpenedBranchTip;
    if (currentlyOpenedBranchTipRes.isErr) {
        console.log("error reading currently opened branch tip: ", currentlyOpenedBranchTipRes.error)
        currentlyOpenedBranchTip = null;
    } else {
        currentlyOpenedBranchTip = currentlyOpenedBranchTipRes.value;
    }

    await db.upsertBranch(branch.id, repoId, branch.name, currentlyOpenedBranchTip);

    return ok(branchId)
}

export async function handleCheckout(args: string[], context: WindowContext): Promise<Result<Unit, string>> {
    // input validation
    if (args.length < 1 || args[0].trim() === "") {
        return err("Not enough arguments provided for checkout command. Expected at least 1 arguments: checkout <branchName>");
    }
    if (!stringRegex.test(args[0])) {
        return err("Invalid branch name. Message must be a non-empty string.");
    }

    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    return await checkout(args[0], ctx.value);
}

export async function checkout(branchName: string, context: WindowContext): Promise<Result<Unit, string>> {
    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const binding = await state.fetchStateForWindow(ctx.value.windowId);
    if (!binding) {
        return err("No repository open in this window.");
    }
    const repoId = binding.repoId;

    const branchIdRes = await db.fetchBranchIdByName(repoId, branchName);
    if (branchIdRes.isErr) {
        return err(branchIdRes.error);
    }

    return await attachRepoToWindow(ctx.value, repoId, branchIdRes.value);
}

export async function touch(repoName: string): Promise<Result<string, string>> {
    const me = await db.fetchMe();
    const repoId = crypto.uuid()
    const branchId = crypto.uuid()

    const repo = git.createRepository(repoId, repoName, me.id);
    const branch = git.createBranch(branchId, "main", repoId)

    await db.createRepository(repo);
    await db.upsertBranch(branch.id, repoId, branch.name, branch.tipHash);
    await state.setRepoState(repoId, branchId);

    return ok(repoId)
}

// FUNCTIONS:
async function edit(repoId: string, context: WindowContext): Promise<Result<Unit, string>> {
    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const currentWindowState = await state.fetchStateForWindow(ctx.value.windowId);
    if (currentWindowState && repoId === currentWindowState.repoId) {
        return ok();
    }

    let branchId: string | undefined;
    const repoState = await state.fetchRepoState(repoId);
    if (repoState) {
        const activeBranch = await db.fetchBranchById(repoState.activeBranchId);
        if (activeBranch.isOk && activeBranch.value.repoId === repoId) {
            branchId = activeBranch.value.id;
        }
    }
    if (!branchId) {
        const branches = await db.fetchBranchesForRepo(repoId);
        if (branches.isErr) {
            return err(branches.error);
        }
        if (branches.value.length === 0) {
            return err("Repository has no branches.");
        }
        const fallback = branches.value.find(b => b.name === "main") ?? branches.value[0];
        branchId = fallback.id;
    }

    return await attachRepoToWindow(ctx.value, repoId, branchId);
}

async function attachRepoToWindow(context: WindowContext, repoId: string, branchId: string): Promise<Result<Unit, string>> {
    const ctx = validContext(context);
    if (ctx.isErr) return err(ctx.error);

    const bindResult = await state.bindRepoToWindow(ctx.value.windowId, ctx.value.sessionId, repoId, branchId);
    if (bindResult.isErr) {
        return err(bindResult.error);
    }

    const previousWindowId = bindResult.value.previousWindowId;
    const previousSessionId = bindResult.value.previousSessionId;
    if (previousWindowId !== undefined && previousWindowId !== ctx.value.windowId) {
        if (previousSessionId) {
            await browserWindow.closeWindow(previousWindowId, previousSessionId);
        } else {
            await browserWindow.closeWindow(previousWindowId);
        }
    }

    void openBranchTabs(ctx.value.windowId, repoId, branchId).catch((error) => {
        console.error("Could not restore tabs for window", ctx.value.windowId, error);
    });
    return ok();
}

export async function listRepositories(): Promise<Repository[]> {
    const repositories = await db.fetchRepositories();

    return repositories;
}

export async function getWindowState(context: WindowContext): Promise<state.WindowState | undefined> {
    if (!context || !Number.isInteger(context.windowId) || context.windowId <= 0) {
        return undefined;
    }
    if (context.sessionId) {
        await state.updateWindowIdForSession(context.sessionId, context.windowId);
    }
    return await state.fetchStateForWindow(context.windowId);
}

export async function renderGraph(windowId: number): Promise<Result<string | null, string>> {
    if (!Number.isInteger(windowId) || windowId <= 0) {
        return ok(null);
    }
    const binding = await state.fetchStateForWindow(windowId);
    if (!binding) {
        return ok(null);
    }
    const repoId = binding.repoId;
    const branchId = binding.branchId;

    const tip = await db.readBranchTip(branchId);
    if (tip.isErr) return err(tip.error);

    if (!tip.value) {
        return ok(`empty graph`);
    }

    const commits = await db.readCommits(repoId);
    const commitGraph = defaultCommitGraph(commits);

    const mermaid = git.renderMermaid(commitGraph, tip.value);
    return ok(mermaid);
}

// Per-window mutex: ensures only one openBranchTabs call is ever in flight
// for a given window at a time. Without this, two checkouts fired in quick
// succession race on clearUnpinnedTabs/createTabs, and whichever call's
// createTabs happens to finish last "wins" — even if it was the older,
// stale checkout. Chaining onto the previous promise for the same wid
// forces later calls to wait for earlier ones to fully finish first.
const windowTabQueues = new Map<number, Promise<void>>();

function withWindowLock(wid: number, task: () => Promise<void>): Promise<void> {
    const previous = windowTabQueues.get(wid) ?? Promise.resolve();
    // Swallow errors from the previous task so one failure doesn't
    // permanently wedge the queue for this window.
    const next = previous.catch(() => {}).then(task);
    windowTabQueues.set(wid, next);
    return next;
}

async function openBranchTabs(wid: number, repoId: string, branchId: string): Promise<void> {
    await withWindowLock(wid, async () => {
        const branchTip = await db.readBranchTip(branchId);
        if (branchTip.isErr) { // empty repo, no tabs need to open
            throw Error("incorrect branch set for current repo?")
        }
        const commitGraph = defaultCommitGraph(await db.readCommits(repoId));
        const latestSnapshotTabs = branchTip.value ? buildSnapshot(commitGraph, branchTip.value).map((t) => t.url) : [];
        console.log("clearing unpinned tabs for windowId: ", wid)
        if (wid <= 0) {
            console.warn("[openBranchTabs] Invalid window ID:", wid, "- skipping browser operations");
            return;
        }
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        await browserWindow.clearUnpinnedTabs(wid);
        while ((await browserWindow.getUnpinnedTabs(wid)).length !== 0) {
            await sleep(500)
        }
        console.log("opening tabs for windowId: ", wid, "repoId: ", repoId, "branchId: ", branchId, "tabs: ", latestSnapshotTabs)
        await browserWindow.createTabs(wid, latestSnapshotTabs);
    });
}

export async function updateSessionId(window: chrome.windows.Window): Promise<void> {
    if (window.type !== "normal" || !window.id || window.id <= 0 || !window.sessionId) {
        return;
    }
    await state.updateWindowIdForSession(window.sessionId, window.id);
}

chrome.windows.onCreated.addListener((window) => {
    void updateSessionId(window);
});

chrome.windows.onRemoved.addListener((windowId) => {
    void state.deleteWindowState(windowId);
});

chrome.runtime.onStartup.addListener(async () => {
    const windows = await chrome.windows.getAll({windowTypes: ["normal"]});
    for (const window of windows) {
        await updateSessionId(window);
    }
});
