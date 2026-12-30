import Dexie from 'dexie';

export async function migrateLegacyDatabase(target: Dexie, legacyName: string): Promise<void> {
    if (!await Dexie.exists(legacyName)) {
        return;
    }

    const schema: Record<string, string> = {};
    for (const table of target.tables) {
        schema[table.name] = [table.schema.primKey.src, ...table.schema.indexes.map((index) => index.src)].join(',');
    }
    const legacy = new Dexie(legacyName);
    legacy.version(target.verno).stores(schema);

    try {
        await legacy.open();
        const rowsByTable = new Map<string, Record<string, unknown>[]>();
        for (const table of target.tables) {
            rowsByTable.set(table.name, await legacy.table(table.name).toArray());
        }

        if (![...rowsByTable.values()].some((rows) => rows.length > 0)) {
            return;
        }

        await target.transaction('rw', target.tables, async () => {
            const targetHasData = (await Promise.all(target.tables.map((table) => table.count())))
                .some((count) => count > 0);
            if (targetHasData) {
                throw new Error(
                    `Cannot migrate legacy database ${legacyName}: the new database ${target.name} already contains data.`,
                );
            }

            for (const table of target.tables) {
                await table.bulkPut(rowsByTable.get(table.name) ?? []);
            }
        });
    } finally {
        legacy.close();
    }
}
