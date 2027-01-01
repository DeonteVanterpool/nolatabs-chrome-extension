import type {AccountSettings} from '../api/client';
import {commitCurrentWindow} from './commit';

export const AUTO_COMMIT_STATE_KEY = 'autoCommitState';

const MIN_COMMIT_INTERVAL_MS = 1_000;
const FAILURE_RETRY_MS = 60_000;

export type AutoCommitState = {
    accountId?: string;
    changesSinceCommit: number;
    lastCommitAt?: number;
};

export type AutoCommitPreferences = Pick<AccountSettings,
    'auto_commit_behaviour' | 'auto_commit_timer_interval' | 'auto_commit_count_interval'>;

let stateQueue: Promise<unknown> = Promise.resolve();
let lastFailureAt = 0;

function withStateLock<T>(task: () => Promise<T>): Promise<T> {
    const result = stateQueue.then(task);
    stateQueue = result.catch(() => undefined);
    return result;
}

async function readState(): Promise<AutoCommitState> {
    const stored = (await chrome.storage.local.get(AUTO_COMMIT_STATE_KEY))[AUTO_COMMIT_STATE_KEY] as Partial<AutoCommitState> | undefined;
    return {
        accountId: typeof stored?.accountId === 'string' ? stored.accountId : undefined,
        changesSinceCommit: typeof stored?.changesSinceCommit === 'number' && Number.isFinite(stored.changesSinceCommit)
            ? Math.max(0, Math.floor(stored.changesSinceCommit))
            : 0,
        lastCommitAt: typeof stored?.lastCommitAt === 'number' && Number.isFinite(stored.lastCommitAt)
            ? stored.lastCommitAt
            : undefined,
    };
}

async function writeState(state: AutoCommitState): Promise<void> {
    await chrome.storage.local.set({[AUTO_COMMIT_STATE_KEY]: state});
}

/** Records a browser-tab change for the count-based auto-commit preference. */
export function recordTabChange(): Promise<void> {
    return withStateLock(async () => {
        const state = await readState();
        state.changesSinceCommit += 1;
        await writeState(state);
    });
}

/** Runs an automatic commit when the account's auto-commit preference says one is due. */
export function runAutoCommit(
    accountId: string,
    preferences: AutoCommitPreferences,
    now = Date.now(),
): Promise<boolean> {
    return withStateLock(async () => {
        if (lastFailureAt !== 0 && now - lastFailureAt < FAILURE_RETRY_MS) return false;

        let state = await readState();
        let stateChanged = false;
        if (state.accountId && state.accountId !== accountId) {
            state = {accountId, changesSinceCommit: 0};
            stateChanged = true;
        } else if (!state.accountId) {
            state.accountId = accountId;
            stateChanged = true;
        }

        const behaviour = preferences.auto_commit_behaviour;
        if (behaviour === 'timer') {
            const interval = Math.max(preferences.auto_commit_timer_interval || 0, MIN_COMMIT_INTERVAL_MS);
            if (state.lastCommitAt !== undefined && now - state.lastCommitAt < interval) {
                if (stateChanged) await writeState(state);
                return false;
            }
        } else if (behaviour === 'count') {
            const threshold = Math.max(Math.floor(preferences.auto_commit_count_interval || 1), 1);
            if (state.changesSinceCommit < threshold) {
                if (stateChanged) await writeState(state);
                return false;
            }
        } else {
            if (state.changesSinceCommit !== 0) stateChanged = true;
            state.changesSinceCommit = 0;
            if (stateChanged) await writeState(state);
            return false;
        }

        try {
            const result = await commitCurrentWindow('Auto-commit', true);
            if (result.isErr) {
                await writeState(state);
                throw new Error(result.error);
            }
            lastFailureAt = 0;
            state.changesSinceCommit = 0;
            state.lastCommitAt = now;
            await writeState(state);
            return result.value !== null;
        } catch (error) {
            lastFailureAt = now;
            throw error;
        }
    });
}
