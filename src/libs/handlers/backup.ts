import {AccountSettings, ApiClient, UpdateAccountSettings} from '../api/client';
import {countCommitsSince, exportStorage, getCloudCredentials, setMlsSnapshot} from '../db/storage';
import {exportState} from '../db/state';
import * as crypto from './cryptography';

// The server limits request bodies to 1 MiB and bytes are sent as a JSON number array.
export const BACKUP_PART_SIZE = 200_000;
const MIN_INTERVAL_MS = 60_000;
const RETRY_DELAY_MS = 5 * 60_000;
const SETTINGS_TTL_MS = 5 * 60_000;
const STATE_KEY = 'backupState';

export type BackupSchedule = {
    behaviour: AccountSettings['auto_push_behaviour'];
    intervalMs: number;
    commitCount: number;
};

export type BackupStatus = BackupSchedule & {lastBackupAt?: number};

type BackupState = {
    accountId: string;
    checkedAt: number;
    hash: string;
    lastBackupAt: number;
};

const client = new ApiClient();
let cachedSettings: {accountId: string; fetchedAt: number; value: AccountSettings} | undefined;
let lastFailureAt = 0;
let running: Promise<unknown> = Promise.resolve();

function exclusively<T>(task: () => Promise<T>): Promise<T> {
    const result = running.then(task);
    running = result.catch(() => undefined);
    return result;
}

function encodeBytes(_key: string, value: unknown): unknown {
    if (value instanceof ArrayBuffer) value = new Uint8Array(value);
    return value instanceof Uint8Array ? {$bytes: crypto.uint8ArrayToBase64(value)} : value;
}

async function requireCredentials() {
    const credentials = await getCloudCredentials();
    if (!credentials) throw new Error('Create a cloud account to use this');
    if (!await crypto.isLoggedIn() || !crypto.hasBackupKey()) {
        throw new Error('Lock and unlock the extension to use cloud settings');
    }
    return credentials;
}

async function readState(accountId: string): Promise<BackupState | undefined> {
    const state: BackupState | undefined = (await chrome.storage.local.get(STATE_KEY))[STATE_KEY] as BackupState | undefined;
    return state?.accountId === accountId ? state : undefined;
}

async function fetchSettings(accountId: string): Promise<AccountSettings> {
    if (cachedSettings?.accountId === accountId && Date.now() - cachedSettings.fetchedAt < SETTINGS_TTL_MS) {
        return cachedSettings.value;
    }
    const result = await client.getSettings();
    if (result.isErr) throw new Error(result.error);
    cachedSettings = {accountId, fetchedAt: Date.now(), value: result.value};
    return result.value;
}

async function performBackup(accountId: string, onlyIfChanged: boolean): Promise<void> {
    const snapshot = crypto.captureMlsSnapshot();
    if (snapshot) await setMlsSnapshot(snapshot);

    const local: Record<string, unknown> = await chrome.storage.local.get(null);
    delete local[STATE_KEY];
    const data = {
        storage: await exportStorage(),
        state: await exportState(),
        extensionStorage: local,
    };

    // The MLS snapshot is re-encrypted with a new nonce each time, so it is not a change.
    const comparable = JSON.stringify(data, (key, value) => key === 'mlsSnapshot' ? undefined : encodeBytes(key, value));
    const hash = crypto.uint8ArrayToHex(await crypto.sha2Hash(crypto.encode(comparable) as Uint8Array<ArrayBuffer>));
    const previous = await readState(accountId);
    const now = Date.now();
    if (onlyIfChanged && previous?.hash === hash) {
        await chrome.storage.local.set({[STATE_KEY]: {...previous, checkedAt: now}});
        return;
    }

    const plaintext = crypto.encode(JSON.stringify({version: 1, createdAt: now, ...data}, encodeBytes));
    let encrypted: Uint8Array;
    try {
        encrypted = crypto.encryptBackup(plaintext);
    } finally {
        plaintext.fill(0);
    }

    for (let part = 0; part * BACKUP_PART_SIZE < encrypted.length; part++) {
        const result = await client.uploadBackup({
            data: Array.from(encrypted.subarray(part * BACKUP_PART_SIZE, (part + 1) * BACKUP_PART_SIZE)),
            timestamp_secs: Math.floor(now / 1000),
            timestamp_nsecs: (now % 1000) * 1_000_000,
            part,
        });
        if (result.isErr) throw new Error(`Backup upload failed: ${result.error}`);
    }
    await chrome.storage.local.set({[STATE_KEY]: {accountId, checkedAt: now, hash, lastBackupAt: now} satisfies BackupState});
}

export function backupNow(): Promise<void> {
    return exclusively(async () => {
        const {accountId} = await requireCredentials();
        await performBackup(accountId, false);
    });
}

/** Backs up if the account's push settings say one is due. Does nothing while locked. */
export function runScheduledBackup(): Promise<void> {
    return exclusively(async () => {
        if (!await crypto.isLoggedIn() || !crypto.hasBackupKey()) return;
        if (Date.now() - lastFailureAt < RETRY_DELAY_MS) return;
        const credentials = await getCloudCredentials();
        if (!credentials) return;

        try {
            const settings = await fetchSettings(credentials.accountId);
            const state = await readState(credentials.accountId);
            if (settings.auto_push_behaviour === 'timer') {
                const interval = Math.max(settings.auto_push_timer_interval, MIN_INTERVAL_MS);
                if (state && Date.now() - state.checkedAt < interval) return;
            } else if (settings.auto_push_behaviour === 'count') {
                const commits = await countCommitsSince(state?.checkedAt ?? 0);
                if (commits < Math.max(settings.auto_push_count_interval, 1)) return;
            } else {
                return;
            }
            await performBackup(credentials.accountId, true);
        } catch (error) {
            lastFailureAt = Date.now();
            throw error;
        }
    });
}

export async function getBackupStatus(): Promise<BackupStatus> {
    const {accountId} = await requireCredentials();
    cachedSettings = undefined;
    const settings = await fetchSettings(accountId);
    return {
        behaviour: settings.auto_push_behaviour,
        intervalMs: settings.auto_push_timer_interval,
        commitCount: settings.auto_push_count_interval,
        lastBackupAt: (await readState(accountId))?.lastBackupAt,
    };
}

export type Preferences = Pick<AccountSettings,
    'preferred_command_style' | 'auto_commit_behaviour' | 'auto_commit_timer_interval' |
    'auto_commit_count_interval' | 'auto_pull_behaviour' | 'auto_pull_timer_interval'>;

export async function getPreferences(): Promise<Preferences> {
    const {accountId} = await requireCredentials();
    cachedSettings = undefined;
    const settings = await fetchSettings(accountId);
    return {
        preferred_command_style: settings.preferred_command_style,
        auto_commit_behaviour: settings.auto_commit_behaviour,
        auto_commit_timer_interval: settings.auto_commit_timer_interval,
        auto_commit_count_interval: settings.auto_commit_count_interval,
        auto_pull_behaviour: settings.auto_pull_behaviour,
        auto_pull_timer_interval: settings.auto_pull_timer_interval,
    };
}

export function savePreferences(preferences: Preferences): Promise<void> {
    return updateAccountSettings(preferences);
}

export function saveBackupSchedule(schedule: BackupSchedule): Promise<void> {
    return updateAccountSettings({
        auto_push_behaviour: schedule.behaviour,
        auto_push_timer_interval: schedule.intervalMs,
        auto_push_count_interval: schedule.commitCount,
    });
}

async function updateAccountSettings(changes: Partial<AccountSettings>): Promise<void> {
    const {accountId} = await requireCredentials();
    cachedSettings = undefined;
    const current = await fetchSettings(accountId);
    const merged = {...current, ...changes};
    const updated: UpdateAccountSettings = {
        ...merged,
        // The server reads and writes this field with different spellings.
        preferred_command_style: merged.preferred_command_style === 'plain-english style' ? 'plain-english' : 'unix',
    };
    const result = await client.updateSettings(updated);
    if (result.isErr) throw new Error(result.error);
    cachedSettings = undefined;
    lastFailureAt = 0;
}
