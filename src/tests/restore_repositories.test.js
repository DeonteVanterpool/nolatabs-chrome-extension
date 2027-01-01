const {parseDeviceSettings, parseRepositoryData, previewRepositories, restoreRepositories} = require('../libs/db/restore_repositories');

const names = ['repos', 'branches', 'commits', 'commitsParents', 'additions', 'deletions', 'tabs', 'userSettings'];
const key = name => `storage:${name}`;

function fixture() {
    const local = {
        'storage:repos': [{id: 'repo', name: 'My-repo', ownerId: 'owner'}],
        'storage:branches': [{id: 'branch', name: 'main', repoId: 'repo', tip: 'old'}],
        'storage:commits': [{hash: 'old', repoId: 'repo', author: 'owner', timestamp: 1, message: 'old', branch: 'main'}],
        'storage:commitsParents': [],
        'storage:additions': [],
        'storage:deletions': [],
        'storage:tabs': [],
        'storage:userSettings': [{singleton: 'global_config', devMode: false, autoCommit: true, autoPush: true, commitMode: 'timer', commitIntervalTime: 6000}],
    };
    const backup = structuredClone(local);
    backup['storage:branches'][0].tip = 'new';
    backup['storage:commits'].push({hash: 'new', repoId: 'repo', author: 'owner', timestamp: 2, message: 'new', branch: 'main'});
    backup['storage:commitsParents'].push({commitId: 'new', parentId: 'old'});
    backup['storage:tabs'].push({id: 42, url: 'https://example.test', title: 'tab', favicon: '', pinned: false});
    backup['storage:additions'].push({commitId: 'new', tabId: 42, after: -1});
    return {local, backup};
}

function database(initial) {
    let data = structuredClone(initial);
    const tables = Object.fromEntries(names.map(name => [name, {
        name,
        toArray: async () => structuredClone(data[key(name)]),
        add: async row => {
            const copy = structuredClone(row);
            if (name === 'tabs') copy.id = 1 + data[key(name)].reduce((max, tab) => Math.max(max, tab.id), 0);
            data[key(name)].push(copy);
            return copy.id;
        },
        put: async row => { data[key(name)] = [structuredClone(row)]; },
    }]));
    return {
        table: name => tables[name],
        transaction: async (_mode, _tables, callback) => {
            const before = structuredClone(data);
            try { return await callback(); } catch (error) { data = before; throw error; }
        },
        data: () => data,
    };
}

test('reviews branch conflicts and restores both histories without replacing the local branch', async () => {
    const {local, backup} = fixture();
    const db = database(local);
    const incoming = parseRepositoryData(backup);
    expect(previewRepositories(incoming, parseRepositoryData(local)).conflicts).toMatchObject([
        {id: 'branch', localTip: 'old', backupTip: 'new'},
    ]);
    await restoreRepositories(db, incoming, JSON.stringify(local), {branch: 'keep-both'});
    expect(db.data()['storage:branches']).toEqual(expect.arrayContaining([
        expect.objectContaining({id: 'branch', tip: 'old'}),
        expect.objectContaining({name: 'main-restored', tip: 'new'}),
    ]));
    expect(db.data()['storage:commits']).toHaveLength(2);
    expect(db.data()['storage:additions'][0].tabId).toBe(db.data()['storage:tabs'][0].id);
    await restoreRepositories(db, incoming, JSON.stringify(db.data()), {branch: 'keep-both'});
    expect(db.data()['storage:branches']).toHaveLength(2);
});

test('requires a decision and refuses changed or inconsistent data', async () => {
    const {local, backup} = fixture();
    const db = database(local);
    const incoming = parseRepositoryData(backup);
    await expect(restoreRepositories(db, incoming, JSON.stringify(local), {})).rejects.toThrow('every conflicting branch');
    await expect(restoreRepositories(db, incoming, '{}', {branch: 'keep-both'})).rejects.toThrow('changed');
    backup['storage:commitsParents'][0].parentId = 'missing';
    expect(() => parseRepositoryData(backup)).toThrow('inconsistent');
    expect(db.data()).toEqual(local);
});

test('rejects differing data for the same commit and rolls back failed restores', async () => {
    const {local, backup} = fixture();
    const db = database(local);
    backup['storage:commits'][0].message = 'different';
    await expect(restoreRepositories(db, parseRepositoryData(backup), JSON.stringify(local), {
        branch: 'keep-both',
    })).rejects.toThrow('differs from local history');
    expect(db.data()).toEqual(local);

    backup['storage:commits'][0].message = 'old';
    db.table('tabs').add = async () => { throw new Error('disk full'); };
    await expect(restoreRepositories(db, parseRepositoryData(backup), JSON.stringify(local), {
        branch: 'keep-both',
    })).rejects.toThrow('disk full');
    expect(db.data()).toEqual(local);
});

test('does not copy restored branch aliases back when their tip is already local', async () => {
    const {local, backup} = fixture();
    backup['storage:branches'].push({id: 'restored-id', name: 'main-restored', repoId: 'repo', tip: 'old'});
    const db = database(local);
    await restoreRepositories(db, parseRepositoryData(backup), JSON.stringify(local), {branch: 'keep-both'});
    expect(db.data()['storage:branches']).toEqual(expect.arrayContaining([
        expect.objectContaining({id: 'branch', name: 'main', tip: 'old'}),
        expect.objectContaining({name: 'main-restored', tip: 'new'}),
    ]));
    expect(db.data()['storage:branches']).toHaveLength(2);
});

test('restores device settings only when selected', async () => {
    const {local, backup} = fixture();
    backup['storage:userSettings'][0].devMode = true;
    const db = database(local);
    await restoreRepositories(db, parseRepositoryData(backup), JSON.stringify(local), {
        branch: 'keep-local',
    });
    expect(db.data()['storage:userSettings'][0].devMode).toBe(false);
    await restoreRepositories(db, parseRepositoryData(backup), JSON.stringify(db.data()), {
        branch: 'keep-local',
    }, parseDeviceSettings(backup));
    expect(db.data()['storage:userSettings'][0].devMode).toBe(true);
});
