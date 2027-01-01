import {Dexie, EntityTable} from 'dexie';
import {Result} from 'true-myth';
import {err, ok} from 'true-myth/result';
import {migrateLegacyDatabase, MigrationDecision} from 'src/libs/db/migrate_legacy_database';
Dexie.debug = true;

export interface WindowState {
    windowId: number,
    sessionId: string | null, // sessionId is null if the window does not have a session id
    repoId: string, // references Repo.id in schema.ts
    branchId: string, // references Branch.id in schema.ts
}

export interface RepoState {
    repoId: string, // references Repo.id in schema.ts
    activeBranchId: string, // references Branch.id in schema.ts
}

export default class LocalState extends Dexie {
    state!: EntityTable<WindowState, "windowId">;
    repoState!: EntityTable<RepoState, "repoId">;

    constructor() {
        super('GranolaTabsState');
        this.version(1).stores({
            state: 'windowId, sessionId, &repoId, &branchId', // one repo per window
        });
        this.version(2).stores({_migrations: '&name'});
        this.version(3).stores({
            state: 'windowId, sessionId, &repoId', // one repo per window, no phantom negative windows
            repoState: 'repoId',
        }).upgrade(async transaction => {
            const rows = await transaction.table('state').toArray() as WindowState[];
            const repoStates = rows.map(row => ({
                repoId: row.repoId,
                activeBranchId: row.branchId,
            } satisfies RepoState));
            if (repoStates.length > 0) {
                await transaction.table('repoState').bulkPut(repoStates);
            }
            await transaction.table('state')
                .filter(row => !Number.isInteger(row.windowId) || row.windowId <= 0)
                .delete();
        });
    }
}

const db = new LocalState();

async function normalizeState(): Promise<void> {
    await db.transaction('rw', [db.state, db.repoState], async () => {
        const rows = await db.state.toArray();
        if (rows.length === 0) return;

        const existingRepoStates = await db.repoState.toArray();
        const knownRepoIds = new Set(existingRepoStates.map(repoState => repoState.repoId));
        const missingRepoStates = rows
            .filter(row => !knownRepoIds.has(row.repoId))
            .map(row => ({
                repoId: row.repoId,
                activeBranchId: row.branchId,
            } satisfies RepoState));
        if (missingRepoStates.length > 0) {
            await db.repoState.bulkPut(missingRepoStates);
        }

        await db.state
            .filter(row => !Number.isInteger(row.windowId) || row.windowId <= 0)
            .delete();
    });
}

async function prepareState(): Promise<void> {
    await migrateLegacyDatabase(db, 'NolaTabsState');
    await normalizeState();
}

let dbReady = prepareState();
void dbReady.catch(() => {});

export function stateMigrationReady(): Promise<void> {
    return dbReady;
}

export async function resolveStateMigration(decision: MigrationDecision): Promise<void> {
    dbReady = migrateLegacyDatabase(db, 'NolaTabsState', decision).then(normalizeState);
    await dbReady;
}

export async function fetchCurrentlyOpenedBranchForRepo(repoId: string): Promise<Result<string, string>> {
    await dbReady;
    const binding = await db.state.where("repoId").equals(repoId).first();
    if (binding) {
        return ok(binding.branchId);
    }
    const repoState = await db.repoState.get(repoId);
    if (repoState) {
        return ok(repoState.activeBranchId);
    }
    return err(`Repo state not found for repoId: ${repoId}`);
}

export async function fetchBranchesForRepo(repoId: string): Promise<string[]> {
    await dbReady;
    const repoState = await db.repoState.get(repoId);
    return repoState ? [repoState.activeBranchId] : [];
}

export async function fetchCurrentlyOpenedRepositories(): Promise<string[]> {
    await dbReady;
    const windows = await db.state.toArray();
    return windows.map((w) => w.repoId);
}

export async function fetchBindingForRepo(repoId: string): Promise<WindowState | undefined> {
    await dbReady;
    return await db.state.where("repoId").equals(repoId).first();
}

export async function fetchRepoState(repoId: string): Promise<RepoState | undefined> {
    await dbReady;
    return await db.repoState.get(repoId);
}

export async function setRepoState(repoId: string, activeBranchId: string): Promise<void> {
    await dbReady;
    await db.repoState.put({repoId, activeBranchId});
}

export async function deleteRepository(repoId: string): Promise<void> {
    await dbReady;
    await db.transaction('rw', [db.state, db.repoState], async () => {
        await db.state.where("repoId").equals(repoId).delete();
        await db.repoState.delete(repoId);
    });
}

export async function fetchStateForWindow(windowId: number): Promise<WindowState | undefined> {
    await dbReady;
    if (!Number.isInteger(windowId) || windowId <= 0) {
        return undefined;
    }
    return await db.state.get(windowId);
}

export interface BindResult {
    previousWindowId?: number;
    previousSessionId?: string | null;
}

/**
 * Binds a repository (and branch) to a window, enforcing one window per repository
 * and one repository per window. Any previous binding for the window or repository
 * is removed atomically. The caller is responsible for closing `previousWindowId`
 * when it is a live window.
 */
export async function bindRepoToWindow(
    windowId: number,
    sessionId: string | null,
    repoId: string,
    branchId: string,
): Promise<Result<BindResult, string>> {
    await dbReady;
    if (!Number.isInteger(windowId) || windowId <= 0) {
        return err("Invalid window ID");
    }
    return await db.transaction('rw', [db.state, db.repoState], async () => {
        const existingRepoBinding = await db.state.where("repoId").equals(repoId).first();
        let previousWindowId: number | undefined;
        let previousSessionId: string | null | undefined;
        if (existingRepoBinding && existingRepoBinding.windowId !== windowId) {
            previousWindowId = existingRepoBinding.windowId;
            previousSessionId = existingRepoBinding.sessionId;
        }

        // This window may already be bound to a different repository.
        await db.state.delete(windowId);
        if (previousWindowId !== undefined) {
            await db.state.delete(previousWindowId);
        }

        await db.state.put({windowId, sessionId, repoId, branchId});
        await db.repoState.put({repoId, activeBranchId: branchId});

        return ok(previousWindowId !== undefined
            ? {previousWindowId, previousSessionId}
            : {});
    });
}

/** Re-associates a persisted binding with the current browser window ID using its session ID. */
export async function updateWindowIdForSession(sessionId: string, windowId: number): Promise<boolean> {
    await dbReady;
    if (!sessionId || !Number.isInteger(windowId) || windowId <= 0) {
        return false;
    }
    return await db.transaction('rw', db.state, async () => {
        const rows = await db.state.where("sessionId").equals(sessionId).toArray();
        if (rows.length === 0) {
            // A live window says this ID belongs to its session. If an older binding sits on
            // the same numeric ID (browser restarts can reuse window IDs), detach it.
            const occupant = await db.state.get(windowId);
            if (occupant && occupant.sessionId && occupant.sessionId !== sessionId) {
                await db.state.delete(windowId);
            }
            return false;
        }
        const row = rows[0];
        if (row.windowId === windowId) {
            return true;
        }
        await db.state.delete(windowId);
        await db.state.delete(row.windowId);
        await db.state.put({...row, windowId});
        return true;
    });
}

export async function deleteWindowState(windowId: number): Promise<void> {
    await dbReady;
    await db.state.delete(windowId);
}
