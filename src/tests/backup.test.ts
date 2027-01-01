import {BACKUP_PART_SIZE, backupNow, reviewBackup, restoreBackup, runScheduledBackup} from '../libs/handlers/backup';

const mockUpload = jest.fn();
const mockStart = jest.fn();
const mockFinish = jest.fn();
const mockSettings = jest.fn();
const mockList = jest.fn();
const mockReconstruct = jest.fn();
jest.mock('../libs/api/client', () => ({
    ApiClient: jest.fn(() => ({
        startIncrementalBackup: (...args: unknown[]) => mockStart(...args),
        uploadIncrementalPart: (...args: unknown[]) => mockUpload(...args),
        finishIncrementalBackup: (...args: unknown[]) => mockFinish(...args),
        getSettings: () => mockSettings(),
        listIncrementalBackups: () => mockList(),
    })),
}));
jest.mock('../libs/db/storage', () => ({
    countCommitsSince: jest.fn(),
    exportStorage: jest.fn(),
    getCloudCredentials: jest.fn(async () => ({accountId: 'account'})),
    setMlsSnapshot: jest.fn(),
    reviewRepositoryRestore: jest.fn(),
    applyRepositoryRestore: jest.fn(),
}));
jest.mock('../libs/handlers/backup_restore', () => ({
    reconstructBackup: (...args: unknown[]) => mockReconstruct(...args),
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
    uuid: jest.fn(() => require('crypto').randomUUID()),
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
    crypto.captureMlsSnapshot.mockReset();
    crypto.encryptBackup.mockImplementation((data: Uint8Array) => {
        plaintext = new TextDecoder().decode(data);
        return new Uint8Array(BACKUP_PART_SIZE + 1);
    });
    mockUpload.mockResolvedValue({isErr: false});
    mockStart.mockResolvedValue({isErr: false});
    mockFinish.mockResolvedValue({isErr: false});
});

test('encrypts all local data and uploads it in parts', async () => {
    await backupNow();

    expect(JSON.parse(plaintext)).toMatchObject({
        version: 2,
        parentId: null,
        changes: {
            'storage:tabs': [{url: 'https://example.test'}],
            'storage:userInfo': [{key: {$bytes: 'AQI='}}],
            windowState: [{windowId: 1}],
            extensionStorage: {preference: 'kept'},
        },
    });
    expect(mockUpload.mock.calls.map(([, part, data]) => [part, data.length])).toEqual([[0, BACKUP_PART_SIZE], [1, 1]]);
    expect(mockStart.mock.calls[0][2]).toBe(2);
    expect(mockFinish).toHaveBeenCalledWith(mockStart.mock.calls[0][0]);
});

test('uploads only changed sections after a complete backup', async () => {
    await backupNow();
    const firstId = mockStart.mock.calls[0][0];
    db.exportStorage.mockResolvedValue({tabs: [{url: 'https://changed.test'}], userInfo: [{key: new Uint8Array([1, 2])}]});
    await backupNow();
    expect(mockStart.mock.calls[1][1]).toBe(firstId);
    expect(JSON.parse(plaintext).changes).toEqual({
        'storage:tabs': [{url: 'https://changed.test'}],
        'storage:userInfo': [{key: {$bytes: 'AQI='}}],
    });
});

test('does not advance the backup head if an upload fails', async () => {
    await backupNow();
    const firstId = mockStart.mock.calls[0][0];
    mockUpload.mockResolvedValueOnce({isErr: true, error: 'network'});
    await expect(backupNow()).rejects.toThrow('network');
    expect((stored.backupState as {headId: string}).headId).toBe(firstId);
    expect(mockFinish).toHaveBeenCalledTimes(1);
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

test('backs up fresh device state even if other data is unchanged', async () => {
    crypto.captureMlsSnapshot.mockReturnValue({ciphertext: new Uint8Array([1]), nonce: new Uint8Array([2])});
    await backupNow();
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000_000);
    mockSettings.mockResolvedValue({isErr: false, value: {
        auto_push_behaviour: 'timer', auto_push_timer_interval: 60_000, auto_push_count_interval: 1,
    }});
    await runScheduledBackup();
    expect(mockFinish).toHaveBeenCalledTimes(2);
    now.mockRestore();
});

test('rejects a restore if another review replaced its preview', async () => {
    mockList.mockResolvedValue({isErr: false, value: []});
    mockReconstruct.mockResolvedValue({});
    const first = {preview: {conflicts: []}};
    const second = {preview: {conflicts: []}};
    db.reviewRepositoryRestore.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const firstReview = await reviewBackup('first');
    const secondReview = await reviewBackup('second');

    await expect(restoreBackup(firstReview.reviewId, {}, false)).rejects.toThrow('review expired');
    expect(db.applyRepositoryRestore).not.toHaveBeenCalled();
    await restoreBackup(secondReview.reviewId, {}, false);
    expect(db.applyRepositoryRestore).toHaveBeenCalledWith(second, {}, false);
    await expect(restoreBackup(secondReview.reviewId, {}, false)).rejects.toThrow('review expired');
});
