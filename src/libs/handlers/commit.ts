import {Commit} from 'src/models/git';
import * as state from 'src/libs/db/state';
import * as db from 'src/libs/db/storage';
import * as helpers from 'src/libs/helpers';
import {Result} from 'true-myth';
import {err, ok} from 'true-myth/result';
import {CommitHashInput, buildSnapshot, calculateDifference, createCommit, defaultCommitGraph} from 'src/libs/logic/git';
import * as browserWindow from 'src/libs/handlers/browserWindow';
import * as crypto from './cryptography';

/** Commits the unpinned tabs of the given (or last focused) window into its bound repository. */
export async function commitCurrentWindow(message: string, skipIfUnchanged = false, windowId?: number): Promise<Result<Commit | null, string>> {
    const currentWindowId = windowId ?? (await browserWindow.getLastFocusedNormalWindow())?.id;
    if (!currentWindowId) {
        return err("no currently focused window id?")
    }
    if (message.trim() === "") {
        return err("Not enough arguments provided for commit command. Expected at least 1 arguments: commit <message>");
    }

    const timestamp = new Date();
    const repoId = await helpers.getOpenedRepoId(currentWindowId);
    if (repoId.isErr) {
        return err(repoId.error);
    }
    const [me, tabs, currentlyOpenedBranchId] = await Promise.all([
        db.fetchMe(),
        browserWindow.getUnpinnedTabs(currentWindowId),
        state.fetchCurrentlyOpenedBranchForRepo(repoId.value)
    ]);

    if (currentlyOpenedBranchId.isErr) {
        throw new Error("no currently opened branch for current repo");
    }
    const parent = await db.readBranchTip(currentlyOpenedBranchId.value);
    if (parent.isErr) {
        return err(parent.error);
    }
    const parents = parent.value ? [parent.value] : [];

    const commitGraph = defaultCommitGraph(await db.readCommits(repoId.value));
    if (skipIfUnchanged) {
        if (parent.value) {
            const previousUrls = buildSnapshot(commitGraph, parent.value).map((tab) => tab.url);
            const currentUrls = tabs.map((tab) => tab.url);
            if (previousUrls.length === currentUrls.length &&
                previousUrls.every((url, index) => url === currentUrls[index])) {
                return ok(null);
            }
        } else if (tabs.length === 0) {
            return ok(null);
        }
    }

    const hashInput = new CommitHashInput(me.id, message, timestamp, tabs, parents);
    console.log("hash: ", hashInput.stringify())
    const hash = await crypto.sha2Hash(crypto.encode(hashInput.stringify()) as Uint8Array<ArrayBuffer>);

    const branch = await db.fetchBranchById(currentlyOpenedBranchId.value);
    if (branch.isErr) {
        return err(branch.error)
    }
    // create the commit
    const snapshotReader = (hash: string) => buildSnapshot(commitGraph, hash)
    const difference = calculateDifference(parents, tabs, snapshotReader);
    const newCommit = createCommit(crypto.decode(hash), me.id, timestamp, message, difference, parents, branch.value.name);

    // update storage
    await db.saveCommitAndUpdateBranch(repoId.value, newCommit, currentlyOpenedBranchId.value);

    return ok(newCommit);
}
