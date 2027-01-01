/**
 * Locally generated six-digit backup code.
 *
 * The plaintext code is kept in chrome.storage.local so it can be shown to the
 * user and included in encrypted backups (via the extensionStorage section).
 * It stays the same across restarts and backups until a new device is added.
 */
export const BACKUP_CODE_KEY = 'backupCode';

const CODE_PATTERN = /^\d{6}$/;
const CODE_SPACE = 1_000_000;
const UINT32_RANGE = 0x1_0000_0000;
const REJECTION_LIMIT = Math.floor(UINT32_RANGE / CODE_SPACE) * CODE_SPACE;

let codeQueue: Promise<unknown> = Promise.resolve();

function exclusively<T>(task: () => Promise<T>): Promise<T> {
    const result = codeQueue.then(task);
    codeQueue = result.catch(() => undefined);
    return result;
}

export function generateBackupCode(): string {
    const value = new Uint32Array(1);
    do {
        crypto.getRandomValues(value);
    } while (value[0] >= REJECTION_LIMIT);
    return String(value[0] % CODE_SPACE).padStart(6, '0');
}

async function readStoredCode(): Promise<string | undefined> {
    const stored = (await chrome.storage.local.get(BACKUP_CODE_KEY))[BACKUP_CODE_KEY];
    return typeof stored === 'string' && CODE_PATTERN.test(stored) ? stored : undefined;
}

export async function getBackupCode(): Promise<string | undefined> {
    return readStoredCode();
}

/** Returns the existing code, or creates and stores one if none is valid. */
export function ensureBackupCode(): Promise<string> {
    return exclusively(async () => {
        const existing = await readStoredCode();
        if (existing) return existing;
        const code = generateBackupCode();
        await chrome.storage.local.set({[BACKUP_CODE_KEY]: code});
        return code;
    });
}

/** Replaces the stored code with a newly generated one. */
export function rotateBackupCode(): Promise<string> {
    return exclusively(async () => {
        const code = generateBackupCode();
        await chrome.storage.local.set({[BACKUP_CODE_KEY]: code});
        return code;
    });
}
