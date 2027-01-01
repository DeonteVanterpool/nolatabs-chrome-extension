import {Dexie, EntityTable} from 'dexie';
import {CommitMode, User} from 'src/models/user';
import * as git from 'src/models/git';
import * as user from 'src/models/user';
import {Repository} from 'src/models/git';
import Result, {err, ok} from 'true-myth/result';
import {Unit} from 'true-myth';
import {migrateLegacyDatabase, MigrationDecision} from 'src/libs/db/migrate_legacy_database';
import {parseDeviceSettings, parseRepositoryData, previewRepositories, restoreRepositories} from 'src/libs/db/restore_repositories';
import type {BackupSections} from 'src/libs/handlers/backup_restore';
import type {ApprovalProof} from 'src/libs/handlers/device_authorization';

interface UserInfo {
    username: string,
    id: string,
    singleton: "global_config",
    email: string,
    passwordVerification: Uint8Array,
    passwordSalt: Uint8Array,
    encryptionKeyNonce: Uint8Array,
    encryptedMasterKey: Uint8Array,
    premium: boolean,
    cloudCredentials?: CloudCredentials,
    pendingCloudSignup?: CloudCredentials,
    mlsSnapshot?: MlsSnapshot,
}

export interface CloudCredentials {
    accountId: string;
    deviceId: string;
    email: string;
    accountSalt: Uint8Array;
    deviceSalt: Uint8Array;
    publicKey: Uint8Array;
    /**
     * The origin device's end-to-end approval proof, verified locally when
     * this device was added to the account. First devices (created by signup)
     * have none. Persisted so a returning device can recognize its prior
     * authorization without trusting the server.
     */
    approval?: ApprovalProof;
}

export interface MlsSnapshot {
    ciphertext: Uint8Array;
    nonce: Uint8Array;
    publicKey: Uint8Array;
    identity: Uint8Array;
}

function validateCloudSnapshot(credentials: CloudCredentials, snapshot: MlsSnapshot): void {
    if (credentials.accountSalt.length !== 16 || credentials.deviceSalt.length !== 16) {
        throw new Error("Invalid cloud device salt");
    }
    if (!credentials.publicKey.length || credentials.publicKey.length !== snapshot.publicKey.length ||
        !credentials.publicKey.every((value, i) => value === snapshot.publicKey[i])) {
        throw new Error("Cloud device and MLS snapshot do not match");
    }
}

interface UserSettings {
    singleton: "global_config",
    devMode: boolean,
    autoCommit: boolean,
    commitIntervalTime: number,
    commitMode: CommitMode,
    autoPush: boolean,
}

interface Repo {
    id: string,
    name: string,
    ownerId: string,
}

interface Branch {
    id: string,
    name: string,
    repoId: string, // references Repo.id
    tip: string | null, // references Commit.hash
}

interface Commit {
    hash: string,
    repoId: string, // references Repo.id
    author: string,
    timestamp: number,
    message: string,
    branch: string,
}

interface CommitParent {
    commitId: string, // references Commit.hash
    parentId: string, // references Commit.hash
}

interface Addition {
    commitId: string, // references Commit.hash
    tabId: number, // references Tab.id
    after: number,
}

interface Deletion {
    commitId: string, // references Commit.hash
    index: number,
}

interface Tab {
    id: number,
    url: string,
    title: string,
    favicon: string,
    pinned: boolean,
}

type Singleton = "global_config";

export default class LocalDB extends Dexie {
    userInfo!: Dexie.Table<UserInfo, Singleton>;
    userSettings!: Dexie.Table<UserSettings, Singleton>
    repos!: EntityTable<Repo, "id">;
    branches!: Dexie.Table<Branch, string>;
    commits!: EntityTable<Commit, "hash">;
    commitsParents!: Dexie.Table<CommitParent, [string, string]> // compound index on commitId and parentId
    additions!: Dexie.Table<Addition, number>
    deletions!: Dexie.Table<Deletion, number>
    tabs!: EntityTable<Tab, "id">;

    constructor() {
        super('GranolaTabsStorage');
        this.version(1).stores({
            userInfo: '&singleton',
            userSettings: '&singleton',
            repos: '&id, &name, ownerId',
            branches: 'id, name, repoId',
            commits: '&hash, repoId, author, timestamp, message',
            commitsParents: '[commitId+parentId]',
            additions: '++,commitId, tabId, after',
            deletions: '++,commitId, index',
            tabs: '++id, url, title, pinned'
        });
        this.version(2).stores({_migrations: '&name'});
    }
}

const db = new LocalDB()
let dbReady = migrateLegacyDatabase(db, 'NolaTabsStorage');
void dbReady.catch(() => {});

export function storageMigrationReady(): Promise<void> {
    return dbReady;
}

export async function resolveStorageMigration(decision: MigrationDecision): Promise<void> {
    dbReady = migrateLegacyDatabase(db, 'NolaTabsStorage', decision);
    await dbReady;
}

// repos ON DELETE, CASCADE to commits
db.repos.hook("deleting", function (repoId, _obj, transaction) {
    transaction.table("commits").where("repoId").equals(repoId).delete();
    transaction.table("branches").where("repoId").equals(repoId).delete();
});

// commits ON DELETE, CASCADE to commitsParents
db.commits.hook("deleting", function (commitId, _obj, transaction) {
    transaction.table("commitsParents").where("commitId").equals(commitId).or("parentId").equals(commitId).delete();
    transaction.table("additions").where("commitId").equals(commitId).delete();
    transaction.table("deletions").where("commitId").equals(commitId).delete();
});

export const readCommits = async (repoId: string) => {
    await dbReady;
    return await db.transaction('r', [db.commits, db.additions, db.deletions, db.commitsParents, db.tabs], async () => {
        return await Promise.all((await db.commits.where("repoId").equals(repoId).toArray()).map(async (c) => {
            let [additions, deletions, parents] = await Promise.all([
                db.additions.where("commitId").equals(c.hash).toArray(),
                db.deletions.where("commitId").equals(c.hash).toArray(),
                db.commitsParents.where("commitId").equals(c.hash).toArray()
            ]);
            let diff = ({
                additions: await Promise.all(additions.map(async (a) => {
                    return {tab: (await db.tabs.get(a.tabId))!, after: a.after} satisfies git.Addition;
                })),
                deletions: deletions.map((d) => {
                    return {index: d.index};
                })
            }) satisfies (git.Diff);
            return ({
                hash: c.hash,
                author: c.author,
                timestamp: new Date(c.timestamp),
                message: c.message,
                diff: diff,
                parents: parents.map(cp => cp.parentId),
                branch: c.branch
            } satisfies git.Commit);
        }));
    });
};

/** Every table, read in one transaction so the copy is consistent. */
export const exportStorage = async (): Promise<Record<string, unknown[]>> => {
    await dbReady;
    return await db.transaction('r', db.tables, async () => Object.fromEntries(
        await Promise.all(db.tables.map(async (table) => [table.name, await table.toArray()]))
    ));
};

const repositoryTableNames = ['repos', 'branches', 'commits', 'commitsParents', 'additions', 'deletions', 'tabs', 'userSettings'] as const;

export async function reviewRepositoryRestore(sections: BackupSections) {
    await dbReady;
    const incoming = parseRepositoryData(sections);
    const deviceSettings = parseDeviceSettings(sections);
    const tables = repositoryTableNames.map(name => db.table(name));
    const current = await db.transaction('r', tables, async () => Object.fromEntries(
        await Promise.all(tables.map(async table => [`storage:${table.name}`, await table.toArray()]))
    ));
    const preview = previewRepositories(incoming, parseRepositoryData(current));
    preview.hasDeviceSettings = !!deviceSettings;
    return {incoming, deviceSettings, expectedLocal: JSON.stringify(current), preview};
}

export async function applyRepositoryRestore(
    review: Awaited<ReturnType<typeof reviewRepositoryRestore>>,
    decisions: Record<string, 'keep-local' | 'keep-both'>,
    restoreDeviceSettings: boolean,
): Promise<void> {
    await dbReady;
    if (restoreDeviceSettings && !review.deviceSettings) throw new Error('Backup has no device settings');
    await restoreRepositories(db, review.incoming, review.expectedLocal, decisions, restoreDeviceSettings ? review.deviceSettings : undefined);
}

export const countCommitsSince = async (timestamp: number): Promise<number> => {
    await dbReady;
    return await db.commits.where("timestamp").above(timestamp).count();
};

export const readBranchTip = async (branchId: string): Promise<Result<string | null, string>> => {
    await dbReady;
    const branch = await db.branches.get(branchId);
    if (!branch) {
        return err("no branch for given id: " + branchId)
    }
    return ok(branch?.tip);
}

export const readRepoFromCommitHash = async (commitHash: string): Promise<Repo | undefined> => {
    await dbReady;
    let commit = await db.commits.get(commitHash);
    if (!commit) {
        return undefined;
    }
    return await db.repos.get(commit.repoId);
}

export const createCommit = async (repoId: string, commit: git.Commit) => {
    await dbReady;
    return await db.transaction('rw', [db.commits, db.additions, db.deletions, db.commitsParents, db.tabs], async () => {
        await db.commits.add({ hash: commit.hash, repoId: repoId, author: commit.author, timestamp: commit.timestamp.getTime(), message: commit.message, branch: commit.branch });
        await Promise.all(commit.diff.additions.map(async (a) => {
            let tabId = await db.tabs.add(a.tab);
            await db.additions.add({commitId: commit.hash, tabId: tabId, after: a.after});
        }));
        await Promise.all(commit.diff.deletions.map(async (d) => {
            await db.deletions.add({commitId: commit.hash, index: d.index});
        }));
        await Promise.all(commit.parents.map(async (p) => {
            await db.commitsParents.add({commitId: commit.hash, parentId: p});
        }));
    });
};

export const upsertBranch = async (id: string, repoId: string, branchName: string, tipHash: string | null) => {
    await dbReady;
    const existingBranch = await db.branches.get(id);
    if (existingBranch) {
        await db.branches.update(id, {tip: tipHash, repoId, name: branchName});
    } else {
        await db.branches.add({name: branchName, id, repoId, tip: tipHash});
    }
};

export const fetchMe = async (): Promise<User> => {
    await dbReady;
    const userInfo = await db.userInfo.get("global_config");
    if (!userInfo) {
        throw new Error("User info not found in storage.");
    }
    const userSettings = await db.userSettings.get("global_config");
    if (!userSettings) {
        throw new Error("User settings not found in storage")
    }
    return {
        username: userInfo.username,
        email: userInfo.email,
        id: userInfo.id,
        premium: userInfo.premium,
        passwordVerification: userInfo.passwordVerification,
        passwordSalt: userInfo.passwordSalt,
        encryptedMasterKey: userInfo.encryptedMasterKey,
        encryptionKeyNonce: userInfo.encryptionKeyNonce,
        settings: {
            ...userSettings
        }
    } satisfies User;
}

export const setSettings = async (settings: user.UserSettings): Promise<boolean> => {
    await dbReady;
    const rows = await db.userSettings.update("global_config", settings);
    return (rows === 1);
}

export const hasUser = async (): Promise<boolean> => {
    await dbReady;
    const userInfo = await db.userInfo.get("global_config");
    return !!userInfo;
}

export const getCloudCredentials = async (): Promise<CloudCredentials | undefined> => {
    await dbReady;
    return (await db.userInfo.get("global_config"))?.cloudCredentials;
}

export const setCloudCredentials = async (credentials: CloudCredentials, snapshot: MlsSnapshot): Promise<void> => {
    validateCloudSnapshot(credentials, snapshot);
    await dbReady;
    await db.transaction('rw', db.userInfo, async () => {
        const existing = await db.userInfo.get("global_config");
        if (!existing) throw new Error("Cannot save cloud credentials without a local user");
        if (existing.cloudCredentials &&
            (existing.cloudCredentials.accountId !== credentials.accountId ||
             existing.cloudCredentials.deviceId !== credentials.deviceId ||
             existing.cloudCredentials.publicKey.length !== credentials.publicKey.length ||
             !existing.cloudCredentials.publicKey.every((value, i) => value === credentials.publicKey[i]))) {
            throw new Error("A different cloud device is already linked");
        }
        await db.userInfo.update("global_config", {cloudCredentials: credentials, mlsSnapshot: snapshot, pendingCloudSignup: undefined});
    });
}

export const getPendingCloudSignup = async (): Promise<CloudCredentials | undefined> => {
    await dbReady;
    return (await db.userInfo.get("global_config"))?.pendingCloudSignup;
}

export const clearCloudCredentials = async (): Promise<void> => {
    await dbReady;
    await db.transaction('rw', db.userInfo, async () => {
        const existing = await db.userInfo.get("global_config");
        if (!existing) throw new Error("Cannot clear cloud credentials without a local user");
        await db.userInfo.update("global_config", {cloudCredentials: undefined, pendingCloudSignup: undefined});
    });
}

export const setPendingCloudSignup = async (credentials: CloudCredentials): Promise<void> => {
    await dbReady;
    await db.transaction('rw', db.userInfo, async () => {
        const existing = await db.userInfo.get("global_config");
        if (!existing) throw new Error("Cannot save signup without a local user");
        if (existing.cloudCredentials) throw new Error("A cloud account is already linked");
        if (existing.pendingCloudSignup &&
            (existing.pendingCloudSignup.accountId !== credentials.accountId ||
             existing.pendingCloudSignup.deviceId !== credentials.deviceId)) {
            throw new Error("Another cloud signup is pending");
        }
        await db.userInfo.update("global_config", {pendingCloudSignup: credentials});
    });
}

export const getMlsSnapshot = async (): Promise<MlsSnapshot | undefined> => {
    await dbReady;
    return (await db.userInfo.get("global_config"))?.mlsSnapshot;
}

export const setMlsSnapshot = async (snapshot: MlsSnapshot): Promise<void> => {
    await dbReady;
    await db.transaction('rw', db.userInfo, async () => {
        const existing = await db.userInfo.get("global_config");
        if (!existing) throw new Error("Cannot save MLS state without a local user");
        if (existing.cloudCredentials) validateCloudSnapshot(existing.cloudCredentials, snapshot);
        await db.userInfo.update("global_config", {mlsSnapshot: snapshot});
    });
}

export const createRepository = async (repo: Repository) => {
    await dbReady;
    await db.repos.add({...repo} satisfies Repo)
}

export const fetchRepositories = async (): Promise<Repository[]> => {
    await dbReady;
    return await db.transaction('r', [db.repos, db.branches], async () => {
        const [repos, allBranches] = await Promise.all([
            db.repos.toArray(),
            db.branches.toArray()
        ]);

        const branchesByRepoId = new Map<string, Branch[]>();
        for (const branch of allBranches) {
            if (!branchesByRepoId.has(branch.repoId)) {
                branchesByRepoId.set(branch.repoId, []);
            }
            branchesByRepoId.get(branch.repoId)!.push(branch);
        }

        return repos.map(r => ({
            id: r.id,
            name: r.name,
            ownerId: r.ownerId,
        }));
    });
}

export const fetchRepositoryIdByName = async (name: string): Promise<Result<string, string>> => {
    await dbReady;
    const id = await db.repos.where("name").equals(name).toArray();
    if (id.length > 1) {
        return err("multiple repositories with same name");
    }
    if (id.length < 1) {
        return err("no repository of name: " + name);
    }
    return ok(id[0].id);
}


export const deleteRepository = async (repoId: string): Promise<Result<Unit, string>> => {
    await dbReady;
    // these are to handle cascading deletes
    const affectedTables = [
        db.repos,
        db.commits,
        db.branches,
        db.commitsParents,
        db.additions,
        db.deletions
    ];

    await db.transaction('rw', affectedTables, async () => {
        await db.repos.delete(repoId);
    });
    return ok()
}

export const renameRepository = async (repoId: string, newName: string): Promise<Result<Unit, string>> => {
    await dbReady;
    await db.repos.update(repoId, {name: newName});
    return ok()
}

export const createUser = async (user: User, cloudCredentials?: CloudCredentials, mlsSnapshot?: MlsSnapshot): Promise<Result<Unit, string>> => {
    if (cloudCredentials) {
        if (!mlsSnapshot) throw new Error("Cloud device requires an MLS snapshot");
        validateCloudSnapshot(cloudCredentials, mlsSnapshot);
    }
    await dbReady;
    const result = await db.transaction('rw', [db.userInfo, db.userSettings], async () => {
        if (await db.userInfo.get("global_config")) {
            return err("user already exists");
        }
        await db.userInfo.add({
            singleton: "global_config",
            ...user,
            ...(cloudCredentials ? {cloudCredentials} : {}),
            ...(mlsSnapshot ? {mlsSnapshot} : {}),
        } satisfies UserInfo);
        await db.userSettings.add({
            singleton: "global_config",
            ...user.settings,
        });
        return ok();
    });
    if (result.isOk) {
        chrome.runtime.sendMessage({kind: "hookCreateUser"}).catch((error) => {
            console.error("Could not notify frontend about local user creation", error);
        });
    }
    return result;
}

export const saveCommitAndUpdateBranch = async (repoId: string, commit: git.Commit, branchId: string) => {
    await dbReady;
    const branch = await db.branches.get(branchId);
    if (!branch) {
        throw new Error("Branch not found for given id: " + branchId);
    }
    const branchName = branch.name;
    return await db.transaction('rw', [db.commits, db.branches, db.additions, db.deletions, db.commitsParents, db.tabs], async () => {
        await createCommit(repoId, commit);
        await upsertBranch(branchId, repoId, branchName ?? "main", commit.hash);
    });
};

export const fetchBranchIdByName = async (repoId: string, branchName: string): Promise<Result<string, string>> => {
    await dbReady;
    const branches = await db.branches.where("repoId").equals(repoId).and(b => b.name === branchName).toArray();
    console.log("branches found for repoId:", repoId, "branchName:", branchName, "branches:", branches);
    console.log(await db.branches.where("repoId").equals(repoId).toArray());
    if (branches.length > 1) {
        return err("multiple branches with same name");
    }
    if (branches.length < 1) {
        return err("no branch of name: " + branchName);
    }
    return ok(branches[0].id);
}

export const fetchBranchById = async (branchId: string): Promise<Result<git.Branch, string>> => {
    await dbReady;
    const branch = await db.branches.get(branchId);
    if (!branch) {
        return err("no branch for given id: " + branchId);
    }
    return ok({
        id: branch.id,
        name: branch.name,
        repoId: branch.repoId,
        tipHash: branch.tip
    } satisfies git.Branch);
}

export const fetchBranchesForRepo = async (repoId: string): Promise<Result<git.Branch[], string>> => {
    await dbReady;
    const branches = await db.branches.where("repoId").equals(repoId).toArray();
    return ok(branches.map(b => ({
        id: b.id,
        name: b.name,
        repoId: b.repoId,
        tipHash: b.tip
    } satisfies git.Branch)));
}
