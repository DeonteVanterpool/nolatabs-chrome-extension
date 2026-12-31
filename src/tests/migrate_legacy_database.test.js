jest.mock('dexie', () => {
    const databases = new Map();
    class Dexie {
        constructor(name) { this.name = name; }
        static exists(name) { return Promise.resolve(databases.has(name)); }
        static databases = databases;
        version() { return {stores: () => {}}; }
        async open() {}
        close() {}
        table(name) { return databases.get(this.name)[name]; }
    }
    return Dexie;
});

const Dexie = require('dexie');
const {migrateLegacyDatabase, MigrationConflict} = require('../libs/db/migrate_legacy_database');

function table(name, rows = []) {
    return {
        name,
        rows,
        schema: {primKey: {src: '&id'}, indexes: []},
        async toArray() { return this.rows.slice(); },
        async count() { return this.rows.length; },
        async clear() { this.rows = []; },
        async bulkPut(values) { this.rows.push(...values); },
        async get(key) { return this.rows.find(row => row.name === key); },
        async put(row) { this.rows.push(row); },
    };
}

function setup(oldRows, currentRows) {
    const legacy = table('items', oldRows);
    const items = table('items', currentRows);
    const migrations = table('_migrations');
    Dexie.databases.set('old', {items: legacy});
    const target = {
        name: 'new',
        tables: [items, migrations],
        table(name) { return this.tables.find(t => t.name === name); },
        async transaction(_mode, _tables, callback) {
            const snapshots = this.tables.map(t => t.rows.slice());
            try { return await callback(); }
            catch (error) {
                this.tables.forEach((t, i) => { t.rows = snapshots[i]; });
                throw error;
            }
        },
    };
    return {target, items, migrations};
}

beforeEach(() => Dexie.databases.clear());

test('requires a decision without changing either dataset', async () => {
    const {target, items, migrations} = setup([{id: 1}], [{id: 2}]);
    await expect(migrateLegacyDatabase(target, 'old')).rejects.toBeInstanceOf(MigrationConflict);
    expect(items.rows).toEqual([{id: 2}]);
    expect(migrations.rows).toEqual([]);
});

test.each([
    ['use-legacy', [{id: 1}]],
    ['keep-current', [{id: 2}]],
])('%s resolves once and does not overwrite later edits', async (decision, expected) => {
    const {target, items} = setup([{id: 1}], [{id: 2}]);
    await migrateLegacyDatabase(target, 'old', decision);
    expect(items.rows).toEqual(expected);
    items.rows.push({id: 3});
    await migrateLegacyDatabase(target, 'old');
    expect(items.rows).toEqual([...expected, {id: 3}]);
});

test('migrates into an empty database without a decision', async () => {
    const {target, items} = setup([{id: 1}], []);
    await migrateLegacyDatabase(target, 'old');
    expect(items.rows).toEqual([{id: 1}]);
});

test('preserves current data if replacement fails', async () => {
    const {target, items, migrations} = setup([{id: 1}], [{id: 2}]);
    items.bulkPut = async () => { throw new Error('write failed'); };
    await expect(migrateLegacyDatabase(target, 'old', 'use-legacy')).rejects.toThrow('write failed');
    expect(items.rows).toEqual([{id: 2}]);
    expect(migrations.rows).toEqual([]);
});
