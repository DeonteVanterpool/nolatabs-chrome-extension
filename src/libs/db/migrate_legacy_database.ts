import Dexie from 'dexie';

export class MigrationConflict extends Error {
    constructor(public readonly legacyName: string, public readonly targetName: string) {
        super(`Both ${legacyName} and ${targetName} contain data.`);
    }
}

export type MigrationDecision = 'keep-current' | 'use-legacy';

export async function migrateLegacyDatabase(target: Dexie, legacyName: string, decision?: MigrationDecision): Promise<void> {
    if (await target.table('_migrations').get(legacyName)) return;
    if (!await Dexie.exists(legacyName)) {
        return;
    }

    const schema: Record<string, string> = {};
    const dataTables = target.tables.filter(table => table.name !== '_migrations');
    for (const table of dataTables) {
        schema[table.name] = [table.schema.primKey.src, ...table.schema.indexes.map((index) => index.src)].join(',');
    }
    const legacy = new Dexie(legacyName);
    legacy.version(1).stores(schema);

    try {
        await legacy.open();
        const rowsByTable = new Map<string, Record<string, unknown>[]>();
        for (const table of dataTables) {
            try {
                rowsByTable.set(table.name, await legacy.table(table.name).toArray());
            } catch (error) {
                // Newer schemas can add tables that never existed in the legacy database.
                if ((error as {name?: string})?.name === 'NotFoundError') {
                    rowsByTable.set(table.name, []);
                    continue;
                }
                throw error;
            }
        }

        if (![...rowsByTable.values()].some((rows) => rows.length > 0)) {
            return;
        }

        await target.transaction('rw', target.tables, async () => {
            const migrations = target.table('_migrations');
            if (await migrations.get(legacyName)) return;
            const targetHasData = (await Promise.all(dataTables.map((table) => table.count())))
                .some((count) => count > 0);
            if (targetHasData && !decision) {
                throw new MigrationConflict(legacyName, target.name);
            }

            if (decision !== 'keep-current') {
                for (const table of dataTables) {
                    await table.clear();
                    await table.bulkPut(rowsByTable.get(table.name) ?? []);
                }
            }
            await migrations.put({name: legacyName});
        });
    } finally {
        legacy.close();
    }
}
