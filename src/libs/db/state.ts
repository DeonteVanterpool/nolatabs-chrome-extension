import {Dexie, EntityTable} from 'dexie';
import {Result} from 'true-myth';
import {err, ok} from 'true-myth/result';
import {migrateLegacyDatabase, MigrationDecision} from 'src/libs/db/migrate_legacy_database';
Dexie.debug = true;

interface State {
    windowId: number | null,
    sessionId: string | null, // sessionId is null if the window does not have a session id
    repoId: string, // references Repo.id in schema.ts
    branchId: string, // references Branch.id in schema.ts
}

export default class LocalState extends Dexie {
    state!: EntityTable<State, "windowId">;

    constructor() {
        super('GranolaTabsState');
        this.version(1).stores({
            state: 'windowId, sessionId, &repoId, &branchId', // one repo per session
        });
        this.version(2).stores({_migrations: '&name'});
    }
}

const db = new LocalState()
let dbReady = migrateLegacyDatabase(db, 'NolaTabsState');
void dbReady.catch(() => {});

export function stateMigrationReady(): Promise<void> {
    return dbReady;
}

export async function resolveStateMigration(decision: MigrationDecision): Promise<void> {
    dbReady = migrateLegacyDatabase(db, 'NolaTabsState', decision);
    await dbReady;
}

export async function fetchCurrentlyOpenedBranchForRepo(repoId: string): Promise<Result<string, string>> {
    await dbReady;
    const repoState = await db.state.where("repoId").equals(repoId).toArray();
    if (repoState.length === 0) {
        return err(`Repo state not found for repoId: ${repoId}`);
    } else if (repoState.length > 1) {
        return err(`Multiple windows are attached to the same repository`);
    }
    return ok(repoState[0].branchId);
}

export async function fetchBranchesForRepo(repoId: string): Promise<string[]> {
    await dbReady;
    const repoState = await db.state.where("repoId").equals(repoId).toArray();
    return repoState.map((v) => v.branchId);
}

export async function fetchCurrentlyOpenedRepositories(): Promise<string[]> {
    await dbReady;
    const windows = await db.state.toArray();
    return windows.map((w) => w.repoId);
}

export async function deleteRepository(repoId: string) {
    await dbReady;
    const deleted = await db.state.where("repoId").equals(repoId).delete();
    if (deleted === 0) {
        throw new Error(`Repo state not found for repoId: ${repoId}`);
    } else if (deleted > 1) {
        throw new Error(`Multiple windows are attached to the same repository`)
    }
    return deleted;
}

export async function exportState(): Promise<State[]> {
    await dbReady;
    return await db.state.toArray();
}

/** Get hook for the current LocalState */
export function getHook() {
    return db.state.hook;
}

async function normalizeWindowId(windowId: number | null): Promise<number> {
    let min = 0;
    await db.state.where("windowId").below(0).each((state) => {
        if (state.windowId !== null && state.windowId < min) {
            min = state.windowId;
        }
    });
    if (windowId === null) {
        return min - 1;
    }
    return windowId;
}

export async function updateWindowStateForRepo(windowId: number | null, sessionId: string | null, repoId: string, branchId: string) {
    await dbReady;
    await db.transaction("rw", [db.state], async () => {
        const normalized = await normalizeWindowId(windowId);

        // If this window was previously attached to a *different* repo,
        // that row is now stale — remove it so we don't leave orphaned state.
        await db.state.delete(normalized);

        // Enforce "one window per repo": if some other window was
        // previously attached to this repo, that mapping is now stale too.
        const modified = await db.state.where("repoId").equals(repoId).delete();

        await createWindowStateForRepo(normalized, sessionId, repoId, branchId);

        if (modified > 1) {
            throw new Error("multiple windows were attached to the same repo");
        }
    });
}

/** Returns true if the windowId was updated. Returns false if session id could not be found in db */
export async function updateWindowIdForSession(sessionId: string, windowId: number): Promise<boolean> {
    await dbReady;
    const modified = await db.state.where("sessionId").equals(sessionId).modify({windowId});
    return !!modified
}

export async function createWindowStateForRepo(windowId: number | null, sessionId: string | null, repoId: string, branchId: string) {
    await dbReady;
    windowId = await normalizeWindowId(windowId);
    console.log(`Creating window state for repoId: ${repoId}, branchId: ${branchId}, windowId: ${windowId}, sessionId: ${sessionId}`);
    await db.state.add({windowId, sessionId, repoId, branchId});
}

export async function fetchStateForWindow(windowId: number) {
    await dbReady;
    return await db.state.get(windowId);
}
