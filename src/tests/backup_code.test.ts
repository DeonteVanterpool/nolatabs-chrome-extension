import {BACKUP_CODE_KEY, ensureBackupCode, getBackupCode, rotateBackupCode} from '../libs/handlers/backup_code';

let stored: Record<string, unknown>;
let setLocal: jest.Mock;

beforeEach(() => {
    stored = {};
    setLocal = jest.fn(async (values: Record<string, unknown>) => {
        Object.assign(stored, values);
    });
    (globalThis as any).chrome = {
        storage: {
            local: {
                get: jest.fn(async (key: string) => ({[key]: stored[key]})),
                set: setLocal,
            },
        },
    };
});

afterEach(() => {
    jest.restoreAllMocks();
});

function mockRandom(...values: number[]) {
    const remaining = [...values];
    jest.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(((array: Uint32Array) => {
        array[0] = remaining.shift()!;
        return array;
    }) as typeof crypto.getRandomValues);
}

test('generates and stores a six-digit code with leading zeros', async () => {
    mockRandom(42);
    expect(await ensureBackupCode()).toBe('000042');
    expect(stored[BACKUP_CODE_KEY]).toBe('000042');
    expect(await getBackupCode()).toBe('000042');
});

test('keeps the existing valid code', async () => {
    stored[BACKUP_CODE_KEY] = '123456';
    expect(await ensureBackupCode()).toBe('123456');
    expect(setLocal).not.toHaveBeenCalled();
});

test('replaces an invalid stored code', async () => {
    stored[BACKUP_CODE_KEY] = '12';
    mockRandom(999999);
    expect(await ensureBackupCode()).toBe('999999');
    expect(stored[BACKUP_CODE_KEY]).toBe('999999');
});

test('rotates the code', async () => {
    stored[BACKUP_CODE_KEY] = '123456';
    mockRandom(7);
    expect(await rotateBackupCode()).toBe('000007');
    expect(stored[BACKUP_CODE_KEY]).toBe('000007');
});

test('rejects biased random values before deriving the code', async () => {
    mockRandom(0xffffffff, 123456);
    expect(await ensureBackupCode()).toBe('123456');
});
