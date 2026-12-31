import {BACKUP_PART_SIZE, backupNow, runScheduledBackup} from '../libs/handlers/backup';

const mockUpload = jest.fn();
const mockSettings = jest.fn();
jest.mock('../libs/api/client', () => ({
    ApiClient: jest.fn(() => ({
        uploadBackup: (...args: unknown[]) => mockUpload(...args),
        getSettings: () => mockSettings(),
    })),
}));
jest.mock('../libs/db/storage', () => ({
    countCommitsSince: jest.fn(),
    exportStorage: jest.fn(),
    getCloudCredentials: jest.fn(async () => ({accountId: 'account'})),
    setMlsSnapshot: jest.fn(),
}));
jest.mock('../libs/db/state', () => ({exportState: jest.fn(async () => [{windowId: 1}])}));
jest.mock('../libs/handlers/cryptography', () => ({
    isLoggedIn: jest.fn(async () => true),
    hasBackupKey: jest.fn(() => true),
    captureMlsSnapshot: jest.fn(),
    encryptBackup: jest.fn(),
    sha2Hash: jest.fn(async (data: Uint8Array) => require('crypto').createHash('sha256').update(data).digest()),
    uint8ArrayToHex: (data: Uint8Array) => Buffer.from(data).toString('hex'),
    uint8ArrayToBase64: (data: Uint8Array) => Buffer.from(data).toString('base64'),
    encode: (text: string) => new TextEncoder().encode(text),
}));

const db = jest.requireMock('../libs/db/storage');
const crypto = jest.requireMock('../libs/handlers/cryptography');
let stored: Record<string, unknown>;
let plaintext: string;

beforeEach(() => {
    jest.clearAllMocks();
    stored = {preference: 'kept'};
    (globalThis as any).chrome = {storage: {local: {
        get: jest.fn(async () => ({...stored})),
        set: jest.fn(async (values) => Object.assign(stored, values)),
    }}};
    db.exportStorage.mockResolvedValue({tabs: [{url: 'https://example.test'}], userInfo: [{key: new Uint8Array([1, 2])}]});
    crypto.hasBackupKey.mockReturnValue(true);
    crypto.encryptBackup.mockImplementation((data: Uint8Array) => {
        plaintext = new TextDecoder().decode(data);
        return new Uint8Array(BACKUP_PART_SIZE + 1);
    });
    mockUpload.mockResolvedValue({isErr: false});
});

test('encrypts all local data and uploads it in parts', async () => {
    await backupNow();

    expect(JSON.parse(plaintext)).toMatchObject({
        storage: {tabs: [{url: 'https://example.test'}], userInfo: [{key: {$bytes: 'AQI='}}]},
        state: [{windowId: 1}],
        extensionStorage: {preference: 'kept'},
    });
    const parts = mockUpload.mock.calls.map(([payload]) => payload);
    expect(parts.map((p) => [p.part, p.data.length])).toEqual([[0, BACKUP_PART_SIZE], [1, 1]]);
    expect(parts[1].timestamp_secs).toBe(parts[0].timestamp_secs);
});

test('refuses to back up while the key is unavailable', async () => {
    crypto.hasBackupKey.mockReturnValue(false);
    await expect(backupNow()).rejects.toThrow('unlock');
    await runScheduledBackup();
    expect(mockUpload).not.toHaveBeenCalled();
});

test('follows the push schedule and skips unchanged data', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(10_000_000);
    const settings = {auto_push_behaviour: 'off', auto_push_timer_interval: 120_000, auto_push_count_interval: 3};
    mockSettings.mockImplementation(async () => ({isErr: false, value: {...settings}}));
    const run = async (at: number) => {
        now.mockReturnValue(at);
        mockUpload.mockClear();
        await runScheduledBackup();
        return mockUpload.mock.calls.length > 0;
    };

    expect(await run(10_000_000)).toBe(false);
    settings.auto_push_behaviour = 'timer';
    expect(await run(11_000_000)).toBe(true);
    db.exportStorage.mockResolvedValue({tabs: []});
    expect(await run(11_060_000)).toBe(false);
    expect(await run(11_400_000)).toBe(true);
    expect(await run(12_000_000)).toBe(false);

    settings.auto_push_behaviour = 'count';
    db.exportStorage.mockResolvedValue({tabs: [{url: 'new'}]});
    db.countCommitsSince.mockResolvedValue(2);
    expect(await run(13_000_000)).toBe(false);
    db.countCommitsSince.mockResolvedValue(3);
    expect(await run(14_000_000)).toBe(true);
    now.mockRestore();
});
