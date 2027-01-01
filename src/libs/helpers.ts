import * as state from 'src/libs/db/state';
import {Result} from "true-myth";
import {err, ok} from "true-myth/result";

export async function getOpenedRepoId(windowId: number): Promise<Result<string, string>> {
    const windowState = await state.fetchStateForWindow(windowId);
    if (!windowState) {
        return err("No repository open in this window.");
    }
    return ok(windowState.repoId);
}

export async function getCurrentBranch(repoId: string): Promise<Result<string, string>> {
    return ok("main"); // TODO: implement branch switching and retrieval in state
}
