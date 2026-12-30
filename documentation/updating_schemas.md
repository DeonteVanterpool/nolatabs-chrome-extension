# Updating local storage schemas

GranolaTabs stores persistent browser data in two Dexie/IndexedDB databases:

- `LocalDB` in `src/libs/db/storage.ts` stores user information, settings, repositories, branches, commits, and tabs.
- `LocalState` in `src/libs/db/state.ts` stores the repository/branch associated with each browser window.

Both databases currently use schema version 1. When changing a table or index:

1. Update the relevant `stores(...)` declaration and increment that database's Dexie version.
2. Add a `.upgrade(...)` migration when existing rows must be transformed; keep it safe for users upgrading from every previously released schema.
3. Test both a fresh database and an upgrade from the previous schema, including primary keys and references between tables.
4. Keep migrations for `NolaTabsStorage` and `NolaTabsState` in mind: the first GranolaTabs access copies legacy data into the new database names and retains the old databases as recovery copies.

Do not change the legacy database names or remove their copy path until the old data has been migrated for all supported users.
