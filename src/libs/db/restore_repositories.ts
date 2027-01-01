import Dexie from 'dexie';
import type {BackupSections} from '../handlers/backup_restore';

type Repo = {id: string; name: string; ownerId: string};
type Branch = {id: string; name: string; repoId: string; tip: string | null};
type Commit = {hash: string; repoId: string; author: string; timestamp: number; message: string; branch: string};
type Parent = {commitId: string; parentId: string};
type Addition = {commitId: string; tabId: number; after: number};
type Deletion = {commitId: string; index: number};
type Tab = {id: number; url: string; title: string; favicon: string; pinned: boolean};

type RepositoryData = {
    repos: Repo[];
    branches: Branch[];
    commits: Commit[];
    commitsParents: Parent[];
    additions: Addition[];
    deletions: Deletion[];
    tabs: Tab[];
};

export type BranchConflict = {
    id: string;
    repoName: string;
    branchName: string;
    localTip: string | null;
    backupTip: string | null;
};

export type RestorePreview = {
    repositories: string[];
    conflicts: BranchConflict[];
    renamedRepositories: string[];
    keptRepositoryNames: {local: string; backup: string}[];
    hasDeviceSettings: boolean;
};

const TABLES = ['repos', 'branches', 'commits', 'commitsParents', 'additions', 'deletions', 'tabs', 'userSettings'] as const;
const isString = (value: unknown): value is string => typeof value === 'string';
const isNumber = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value);

function rows<T>(sections: BackupSections, name: string, guard: (row: Record<string, unknown>) => boolean): T[] {
    const data = sections[`storage:${name}`];
    if (!Array.isArray(data) || !data.every(row => isRecord(row) && guard(row))) {
        throw new Error(`Invalid or missing backup table: ${name}`);
    }
    return data as T[];
}

function unique(values: string[], label: string): void {
    if (new Set(values).size !== values.length) throw new Error(`Duplicate ${label} in backup`);
}

export function parseRepositoryData(sections: BackupSections): RepositoryData {
    const data: RepositoryData = {
        repos: rows(sections, 'repos', r => isString(r.id) && isString(r.name) && isString(r.ownerId)),
        branches: rows(sections, 'branches', r => isString(r.id) && isString(r.name) && isString(r.repoId) && (r.tip === null || isString(r.tip))),
        commits: rows(sections, 'commits', r => isString(r.hash) && isString(r.repoId) && isString(r.author) && isNumber(r.timestamp) && isString(r.message) && isString(r.branch)),
        commitsParents: rows(sections, 'commitsParents', r => isString(r.commitId) && isString(r.parentId)),
        additions: rows(sections, 'additions', r => isString(r.commitId) && isNumber(r.tabId) && isNumber(r.after)),
        deletions: rows(sections, 'deletions', r => isString(r.commitId) && isNumber(r.index)),
        tabs: rows(sections, 'tabs', r => isNumber(r.id) && isString(r.url) && isString(r.title) && isString(r.favicon) && typeof r.pinned === 'boolean'),
    };
    unique(data.repos.map(r => r.id), 'repository');
    unique(data.repos.map(r => r.name), 'repository name');
    unique(data.branches.map(b => b.id), 'branch');
    unique(data.commits.map(c => c.hash), 'commit');
    unique(data.tabs.map(t => String(t.id)), 'tab');
    unique(data.commitsParents.map(p => JSON.stringify([p.commitId, p.parentId])), 'commit parent');
    const repos = new Set(data.repos.map(r => r.id));
    const commits = new Map(data.commits.map(c => [c.hash, c]));
    const tabs = new Set(data.tabs.map(t => t.id));
    if (data.commits.some(c => !repos.has(c.repoId)) ||
        data.branches.some(b => !repos.has(b.repoId) || (b.tip !== null && commits.get(b.tip)?.repoId !== b.repoId)) ||
        data.commitsParents.some(p => !commits.has(p.commitId) || commits.get(p.commitId)?.repoId !== commits.get(p.parentId)?.repoId) ||
        data.additions.some(a => !commits.has(a.commitId) || !tabs.has(a.tabId)) ||
        data.deletions.some(d => !commits.has(d.commitId))) {
        throw new Error('Backup contains missing or inconsistent repository references');
    }
    return data;
}

function findBranch(local: RepositoryData, branch: Branch): Branch | undefined {
    return local.branches.find(b => b.id === branch.id) ??
        local.branches.find(b => b.repoId === branch.repoId && b.name === branch.name);
}

export function previewRepositories(incoming: RepositoryData, local: RepositoryData): RestorePreview {
    const conflicts: BranchConflict[] = [];
    for (const branch of incoming.branches) {
        const existing = findBranch(local, branch);
        if (existing && (existing.repoId !== branch.repoId || existing.tip !== branch.tip)) {
            conflicts.push({
                id: branch.id,
                repoName: incoming.repos.find(r => r.id === branch.repoId)!.name,
                branchName: branch.name,
                localTip: existing.tip,
                backupTip: branch.tip,
            });
        }
    }
    const renamedRepositories = incoming.repos.filter(repo =>
        !local.repos.some(current => current.id === repo.id) &&
        local.repos.some(current => current.name === repo.name)
    ).map(repo => repo.name);
    const keptRepositoryNames = incoming.repos.flatMap(repo => {
        const existing = local.repos.find(current => current.id === repo.id);
        return existing && existing.name !== repo.name ? [{local: existing.name, backup: repo.name}] : [];
    });
    return {repositories: incoming.repos.map(r => r.name), conflicts, renamedRepositories, keptRepositoryNames, hasDeviceSettings: false};
}

function groupByCommit<T extends {commitId: string}>(items: T[]): Map<string, T[]> {
    const groups = new Map<string, T[]>();
    for (const item of items) {
        const group = groups.get(item.commitId) ?? [];
        group.push(item);
        groups.set(item.commitId, group);
    }
    return groups;
}

function indexData(data: RepositoryData) {
    return {
        commits: new Map(data.commits.map(commit => [commit.hash, commit])),
        tabs: new Map(data.tabs.map(tab => [tab.id, tab])),
        additions: groupByCommit(data.additions),
        deletions: groupByCommit(data.deletions),
        parents: groupByCommit(data.commitsParents),
    };
}

function commitDetails(data: ReturnType<typeof indexData>, hash: string): string {
    const commit = data.commits.get(hash);
    const additions = (data.additions.get(hash) ?? []).map(a => {
        const tab = data.tabs.get(a.tabId);
        if (!tab) throw new Error('Missing commit tab');
        return {after: a.after, tab: {url: tab.url, title: tab.title, favicon: tab.favicon, pinned: tab.pinned}};
    });
    const deletions = (data.deletions.get(hash) ?? []).map(d => d.index);
    const parents = (data.parents.get(hash) ?? []).map(p => p.parentId).sort();
    return JSON.stringify({commit, additions, deletions, parents});
}

function unusedName(name: string, existing: Set<string>): string {
    let result = `${name}-restored`;
    for (let n = 2; existing.has(result); n++) result = `${name}-restored-${n}`;
    existing.add(result);
    return result;
}

export async function restoreRepositories(
    db: Dexie,
    incoming: RepositoryData,
    expectedLocal: string,
    decisions: Record<string, 'keep-local' | 'keep-both'>,
    deviceSettings?: Record<string, unknown>,
): Promise<void> {
    const tables = TABLES.map(name => db.table(name));
    await db.transaction('rw', tables, async () => {
        const current = Object.fromEntries(await Promise.all(tables.map(async table =>
            [`storage:${table.name}`, await table.toArray()]
        )));
        if (JSON.stringify(current) !== expectedLocal) throw new Error('Local data changed. Review the backup again.');
        const local = parseRepositoryData(current);
        const preview = previewRepositories(incoming, local);
        if (preview.conflicts.some(conflict => !['keep-local', 'keep-both'].includes(decisions[conflict.id]))) {
            throw new Error('Choose how to handle every conflicting branch');
        }

        const localIndex = indexData(local);
        const incomingIndex = indexData(incoming);
        for (const repo of incoming.repos) {
            const existing = local.repos.find(currentRepo => currentRepo.id === repo.id);
            if (existing && existing.ownerId !== repo.ownerId) {
                throw new Error(`Repository ${repo.name} has a different owner; no data was changed`);
            }
        }
        for (const commit of incoming.commits) {
            if (localIndex.commits.has(commit.hash) && commitDetails(incomingIndex, commit.hash) !== commitDetails(localIndex, commit.hash)) {
                throw new Error(`Commit ${commit.hash} differs from local history; no data was changed`);
            }
        }

        const repoNames = new Set(local.repos.map(repo => repo.name));
        for (const repo of incoming.repos) {
            if (local.repos.some(currentRepo => currentRepo.id === repo.id)) continue;
            const name = repoNames.has(repo.name) ? unusedName(repo.name, repoNames) : repo.name;
            repoNames.add(name);
            await db.table('repos').add({...repo, name});
        }
        for (const commit of incoming.commits) {
            if (localIndex.commits.has(commit.hash)) continue;
            await db.table('commits').add(commit);
            for (const parent of incomingIndex.parents.get(commit.hash) ?? []) {
                await db.table('commitsParents').add(parent);
            }
            for (const addition of incomingIndex.additions.get(commit.hash) ?? []) {
                const tab = incomingIndex.tabs.get(addition.tabId)!;
                const newTabId = await db.table('tabs').add({
                    url: tab.url, title: tab.title, favicon: tab.favicon, pinned: tab.pinned,
                });
                await db.table('additions').add({...addition, tabId: newTabId});
            }
            for (const deletion of incomingIndex.deletions.get(commit.hash) ?? []) {
                await db.table('deletions').add(deletion);
            }
        }
        for (const branch of incoming.branches) {
            const existing = findBranch(local, branch);
            if (existing && existing.repoId === branch.repoId && existing.tip === branch.tip) continue;
            if (existing && decisions[branch.id] === 'keep-local') continue;
            // A restored branch copied back from another device adds no history if its tip is
            // already reachable from a local branch in the same repository.
            if (/-restored(?:-\d+)?$/.test(branch.name) &&
                local.branches.some(currentBranch => currentBranch.repoId === branch.repoId && currentBranch.tip === branch.tip)) {
                continue;
            }
            const restoredPrefix = `${branch.name}-restored`;
            if (existing && local.branches.some(currentBranch =>
                currentBranch.repoId === branch.repoId && currentBranch.tip === branch.tip &&
                (currentBranch.name === restoredPrefix ||
                    (currentBranch.name.startsWith(`${restoredPrefix}-`) &&
                        /^\d+$/.test(currentBranch.name.slice(restoredPrefix.length + 1))))
            )) continue;
            const names = new Set(local.branches.filter(b => b.repoId === branch.repoId).map(b => b.name));
            const name = names.has(branch.name) ? unusedName(branch.name, names) : branch.name;
            const id = existing ? crypto.randomUUID() : branch.id;
            const restored = {...branch, id, name};
            await db.table('branches').add(restored);
            local.branches.push(restored);
        }
        if (deviceSettings) await db.table('userSettings').put(deviceSettings);
    });
}

export function parseDeviceSettings(sections: BackupSections): Record<string, unknown> | undefined {
    const data = sections['storage:userSettings'];
    if (data === undefined) return undefined;
    if (!Array.isArray(data)) throw new Error('Invalid or missing device settings in backup');
    if (data.length === 0) return undefined;
    if (data.length !== 1 || !isRecord(data[0])) throw new Error('Invalid device settings in backup');
    const settings = data[0];
    if (settings.singleton !== 'global_config' || typeof settings.devMode !== 'boolean' ||
        typeof settings.autoCommit !== 'boolean' || typeof settings.autoPush !== 'boolean' ||
        !isNumber(settings.commitIntervalTime) || settings.commitIntervalTime < 0 ||
        typeof settings.commitMode !== 'string' || !['smart', 'timer', 'greedy'].includes(settings.commitMode)) {
        throw new Error('Invalid device settings in backup');
    }
    return {
        singleton: settings.singleton, devMode: settings.devMode, autoCommit: settings.autoCommit,
        autoPush: settings.autoPush, commitIntervalTime: settings.commitIntervalTime, commitMode: settings.commitMode,
    };
}
