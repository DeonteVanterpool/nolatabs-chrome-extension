import {reconstructBackup, reconstructLegacyBackup} from '../libs/handlers/backup_restore';
import type {ApiClient, IncrementalBackup} from '../libs/api/client';

jest.mock('../libs/handlers/cryptography', () => ({
    decryptBackup: (bytes: Uint8Array) => bytes,
}));

const versions: IncrementalBackup[] = [
    {id: 'base', parent_id: null, device_id: 'a', created: '2027-01-01T00:00:00Z', part_count: 1},
    {id: 'child', parent_id: 'base', device_id: 'a', created: '2027-01-02T00:00:00Z', part_count: 1},
];

function clientWith(envelopes: Record<string, unknown>): ApiClient {
    return {
        getIncrementalPart: jest.fn(async (id: string) => ({
            isErr: false,
            value: new TextEncoder().encode(JSON.stringify(envelopes[id])),
        })),
    } as unknown as ApiClient;
}

test('reconstructs changed sections from a complete chain', async () => {
    const client = clientWith({
        base: {version: 2, id: 'base', parentId: null, changes: {a: [1], b: [2]}},
        child: {version: 2, id: 'child', parentId: 'base', changes: {a: [3]}, removed: ['b']},
    });
    await expect(reconstructBackup(client, versions, 'child')).resolves.toEqual({a: [3]});
});

test('rejects missing ancestors and mismatched encrypted identities', async () => {
    await expect(reconstructBackup(clientWith({}), versions.slice(1), 'child')).rejects.toThrow('missing');
    const client = clientWith({base: {version: 2, id: 'wrong', parentId: null, changes: {}}});
    await expect(reconstructBackup(client, versions, 'child')).rejects.toThrow('mismatched');
});

test('rejects cycles and unavailable parts', async () => {
    await expect(reconstructBackup(clientWith({}), [
        {...versions[0], parent_id: 'child'}, versions[1],
    ], 'child')).rejects.toThrow('history');
    const client = {getIncrementalPart: jest.fn(async () => ({isErr: true, error: 'missing'}))} as unknown as ApiClient;
    await expect(reconstructBackup(client, versions, 'base')).rejects.toThrow('missing');
});

test('reads legacy backups from the creating device', async () => {
    const data = {version: 1, storage: {repos: []}, state: [], extensionStorage: {}};
    const getBackup = jest.fn(async () => ({
        isErr: false, value: new TextEncoder().encode(JSON.stringify(data)),
    }));
    const client = {getBackup} as unknown as ApiClient;
    await expect(reconstructLegacyBackup(client, {
        device_id: 'device', timestamp: '2027-01-02T03:04:05.123', parts: 1,
    })).resolves.toEqual({'storage:repos': [], windowState: [], extensionStorage: {}});
    expect(getBackup).toHaveBeenCalledWith(Date.parse('2027-01-02T03:04:05Z') / 1000, 123000000, 0, 'device');
});
