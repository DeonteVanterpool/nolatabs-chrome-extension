import {AccountSettings, ApiClient, IncrementalBackup, UpdateAccountSettings} from '../api/client';
import {applyRepositoryRestore, CloudCredentials, countCommitsSince, exportStorage, getCloudCredentials, reviewRepositoryRestore, setMlsSnapshot} from '../db/storage';
import {BackupChoice, BackupSections, legacyBackupId, reconstructBackup, reconstructLegacyBackup} from './backup_restore';
import {AUTO_COMMIT_STATE_KEY, runAutoCommit} from './auto_commit';
import {ensureBackupCode} from './backup_code';
import * as crypto from './cryptography';

// The server limits request bodies to 1 MiB and bytes are sent as a JSON number array.
export const BACKUP_PART_SIZE = 200_000;
const MIN_INTERVAL_MS = 60_000;
const MIN_AUTO_INTERVAL_MS = 1_000;
const RETRY_DELAY_MS = 5 * 60_000;
const SETTINGS_TTL_MS = 5 * 60_000;
const STATE_KEY = 'backupState';
const SYNC_STATE_KEY = 'backupSyncState';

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
    headId?: string;
    sectionHashes?: Record<string, string>;
    chainDepth?: number;
};

type BackupSyncState = {
    accountId: string;
    syncedDevices: Record<string, string>;
    lastPullAt?: number;
};

const client = new ApiClient();
let cachedSettings: {accountId: string; fetchedAt: number; value: AccountSettings} | undefined;
let lastFailureAt = 0;
let running: Promise<unknown> = Promise.resolve();
let pendingRestore: {accountId: string; reviewId: string; review: Awaited<ReturnType<typeof reviewRepositoryRestore>>} | undefined;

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

async function readSyncState(accountId: string): Promise<BackupSyncState | undefined> {
    const state: BackupSyncState | undefined = (await chrome.storage.local.get(SYNC_STATE_KEY))[SYNC_STATE_KEY] as BackupSyncState | undefined;
    return state?.accountId === accountId ? state : undefined;
}

async function mergeSyncedSections(sections: BackupSections): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
        const review = await reviewRepositoryRestore(sections);
        const decisions: Record<string, 'keep-local' | 'keep-both'> = {};
        for (const conflict of review.preview.conflicts) {
            // Automatic sync must never discard either side of a diverged branch.
            decisions[conflict.id] = 'keep-both';
        }
        try {
            await applyRepositoryRestore(review, decisions, false);
            return;
        } catch (error) {
            if (attempt < 2 && error instanceof Error && error.message === 'Local data changed. Review the backup again.') {
                continue;
            }
            throw error;
        }
    }
}

/** Merges the newest backup from every other device using the backup endpoints. */
async function syncRemoteBackups(credentials: CloudCredentials): Promise<void> {
    const {accountId} = credentials;
    const now = Date.now();
    const syncState = await readSyncState(accountId);
    const syncedDevices = {...(syncState?.syncedDevices ?? {})};
    const saveSyncState = () => chrome.storage.local.set({
        [SYNC_STATE_KEY]: {accountId, syncedDevices, lastPullAt: now} satisfies BackupSyncState,
    });

    const listed = await client.listIncrementalBackups().catch(error => {
        console.error('Could not check backups for automatic sync', error instanceof Error ? error.message : String(error));
        return undefined;
    });
    if (!listed) {
        await saveSyncState();
        return;
    }
    if (listed.isErr) {
        console.error('Could not check backups for automatic sync', listed.error);
        await saveSyncState();
        return;
    }

    const latestByDevice = new Map<string, IncrementalBackup>();
    for (const version of listed.value) {
        if (version.device_id === credentials.deviceId) continue;
        const current = latestByDevice.get(version.device_id);
        if (!current || Date.parse(version.created) > Date.parse(current.created)) {
            latestByDevice.set(version.device_id, version);
        }
    }

    for (const [deviceId, version] of latestByDevice) {
        if (syncedDevices[deviceId] === version.id) continue;
        try {
            const sections = await reconstructBackup(client, listed.value, version.id);
            await mergeSyncedSections(sections);
            syncedDevices[deviceId] = version.id;
        } catch (error) {
            console.error(`Could not automatically sync backup from device ${deviceId}`, error instanceof Error ? error.message : String(error));
        }
    }
    await saveSyncState();
}

export function clearCachedAccountSettings(): void {
    cachedSettings = undefined;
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

async function pullBeforeBackup(credentials: CloudCredentials): Promise<void> {
    try {
        const settings = await fetchSettings(credentials.accountId);
        if (settings.auto_pull_behaviour === 'on') {
            await syncRemoteBackups(credentials);
        }
    } catch (error) {
        console.error('Could not check automatic pull before backup', error instanceof Error ? error.message : String(error));
    }
}

async function performBackup(credentials: CloudCredentials, onlyIfChanged: boolean, skipAutoPull = false): Promise<void> {
    if (!skipAutoPull) await pullBeforeBackup(credentials);

    const {accountId} = credentials;
    await ensureBackupCode();
    const snapshot = crypto.captureMlsSnapshot();
    if (snapshot) await setMlsSnapshot(snapshot);

    const local: Record<string, unknown> = await chrome.storage.local.get(null);
    delete local[STATE_KEY];
    delete local[SYNC_STATE_KEY];
    delete local[AUTO_COMMIT_STATE_KEY];
    const storage = await exportStorage();
    const sections: Record<string, unknown> = {
        ...Object.fromEntries(Object.entries(storage).map(([name, value]) => [`storage:${name}`, value])),
        extensionStorage: local,
    };

    // The MLS snapshot is re-encrypted with a new nonce each time, so it is not a change.
    const comparable = JSON.stringify(sections, (key, value) => key === 'mlsSnapshot' ? undefined : encodeBytes(key, value));
    const hash = crypto.uint8ArrayToHex(await crypto.sha2Hash(crypto.encode(comparable) as Uint8Array<ArrayBuffer>));
    const previous = await readState(accountId);
    const now = Date.now();
    if (onlyIfChanged && !snapshot && previous?.hash === hash) {
        await chrome.storage.local.set({[STATE_KEY]: {...previous, checkedAt: now}});
        return;
    }

    const parentId = previous?.headId && previous.sectionHashes && (previous.chainDepth ?? 512) < 511
        ? previous.headId : null;
    const sectionHashes: Record<string, string> = {};
    const changes: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(sections)) {
        const encoded = JSON.stringify(value, (key, item) => key === 'mlsSnapshot' ? undefined : encodeBytes(key, item));
        sectionHashes[name] = crypto.uint8ArrayToHex(await crypto.sha2Hash(crypto.encode(encoded) as Uint8Array<ArrayBuffer>));
        if (!parentId || sectionHashes[name] !== previous?.sectionHashes?.[name] || name === 'storage:userInfo') {
            changes[name] = value;
        }
    }
    const id = crypto.uuid();
    const removed = parentId
        ? Object.keys(previous?.sectionHashes ?? {}).filter(name => !(name in sections))
        : [];
    const plaintext = crypto.encode(JSON.stringify({version: 2, id, parentId, createdAt: now, changes, removed}, encodeBytes));
    let encrypted: Uint8Array;
    try {
        encrypted = crypto.encryptBackup(plaintext);
    } finally {
        plaintext.fill(0);
    }

    const partCount = Math.ceil(encrypted.length / BACKUP_PART_SIZE);
    if (partCount < 1 || partCount > 256) throw new Error('Backup exceeds the 51 MB maximum size');
    const started = await client.startIncrementalBackup(id, parentId, partCount);
    if (started.isErr) throw new Error(`Backup start failed: ${started.error}`);
    for (let part = 0; part < partCount; part++) {
        const result = await client.uploadIncrementalPart(id, part, encrypted.subarray(part * BACKUP_PART_SIZE, (part + 1) * BACKUP_PART_SIZE));
        if (result.isErr) throw new Error(`Backup upload failed: ${result.error}`);
    }
    const finished = await client.finishIncrementalBackup(id);
    if (finished.isErr) throw new Error(`Backup could not be completed: ${finished.error}`);
    await chrome.storage.local.set({[STATE_KEY]: {
        accountId, checkedAt: now, hash, lastBackupAt: now, headId: id, sectionHashes,
        chainDepth: parentId ? (previous?.chainDepth ?? 0) + 1 : 0,
    } satisfies BackupState});
}

export function backupNow(): Promise<void> {
    return exclusively(async () => {
        const credentials = await requireCredentials();
        await performBackup(credentials, false);
    });
}

export async function listBackupVersions() {
    await requireCredentials();
    const result = await client.listIncrementalBackups();
    if (result.isErr) throw new Error(`Could not list backups: ${result.error}`);
    const legacy = await client.listBackups();
    if (legacy.isErr) throw new Error(`Could not list legacy backups: ${legacy.error}`);
    const choices: BackupChoice[] = [
        ...result.value.map(version => ({
            id: version.id, device_id: version.device_id, created: version.created, kind: 'incremental' as const,
        })),
        ...legacy.value.map(version => ({
            id: legacyBackupId(version), device_id: version.device_id, created: `${version.timestamp}Z`, kind: 'legacy' as const,
        })),
    ];
    return choices.sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
}

export function clearPendingRestore(): void {
    pendingRestore = undefined;
}

export function reviewBackup(id: string) {
    return exclusively(async () => {
        clearPendingRestore();
        const {accountId} = await requireCredentials();
        const sections = id.startsWith('legacy:')
            ? await (async () => {
                const result = await client.listBackups();
                if (result.isErr) throw new Error(`Could not list legacy backups: ${result.error}`);
                const selected = result.value.find(version => legacyBackupId(version) === id);
                if (!selected) throw new Error('Backup not found');
                return reconstructLegacyBackup(client, selected);
            })()
            : await (async () => {
                const result = await client.listIncrementalBackups();
                if (result.isErr) throw new Error(`Could not list backups: ${result.error}`);
                return reconstructBackup(client, result.value, id);
            })();
        const review = await reviewRepositoryRestore(sections);
        const reviewId = crypto.uuid();
        pendingRestore = {accountId, reviewId, review};
        return {reviewId, preview: review.preview};
    });
}

export function restoreBackup(reviewId: string, decisions: Record<string, 'keep-local' | 'keep-both'>, restoreDeviceSettings: boolean): Promise<void> {
    return exclusively(async () => {
        const {accountId} = await requireCredentials();
        if (typeof restoreDeviceSettings !== 'boolean') throw new Error('Invalid settings restore selection');
        if (!pendingRestore || pendingRestore.accountId !== accountId || pendingRestore.reviewId !== reviewId) {
            throw new Error('The review expired. Review the backup again.');
        }
        await applyRepositoryRestore(pendingRestore.review, decisions, restoreDeviceSettings);
        clearPendingRestore();
    });
}

async function pushIfDue(credentials: CloudCredentials, settings: AccountSettings, now: number, skipAutoPull = false): Promise<void> {
    const state = await readState(credentials.accountId);
    if (settings.auto_push_behaviour === 'timer') {
        const interval = Math.max(settings.auto_push_timer_interval, MIN_INTERVAL_MS);
        if (state && now - state.checkedAt < interval) return;
    } else if (settings.auto_push_behaviour === 'count') {
        const commits = await countCommitsSince(state?.checkedAt ?? 0);
        if (commits < Math.max(settings.auto_push_count_interval, 1)) return;
    } else {
        return;
    }
    await performBackup(credentials, true, skipAutoPull);
}

async function pullIfTimerDue(credentials: CloudCredentials, settings: AccountSettings, now: number): Promise<void> {
    if (settings.auto_pull_behaviour !== 'timer') return;
    const state = await readSyncState(credentials.accountId);
    const interval = Math.max(settings.auto_pull_timer_interval, MIN_AUTO_INTERVAL_MS);
    if (state?.lastPullAt !== undefined && now - state.lastPullAt < interval) return;
    await syncRemoteBackups(credentials);
}

/** Backs up if the account's push settings say one is due. Does nothing while locked or without premium. */
export function runScheduledBackup(premium: boolean = true): Promise<void> {
    return exclusively(async () => {
        if (!premium || !await crypto.isLoggedIn() || !crypto.hasBackupKey()) return;
        const now = Date.now();
        if (now - lastFailureAt < RETRY_DELAY_MS) return;
        const credentials = await getCloudCredentials();
        if (!credentials) return;

        try {
            const settings = await fetchSettings(credentials.accountId);
            await pushIfDue(credentials, settings, now);
            lastFailureAt = 0;
        } catch (error) {
            lastFailureAt = now;
            throw error;
        }
    });
}

/**
 * Runs auto-pull, auto-commit, and auto-push according to the account
 * preferences. Auto-commit is free; pulls and pushes need premium.
 */
export function runScheduledTasks(premium: boolean = true): Promise<void> {
    return exclusively(async () => {
        if (!await crypto.isLoggedIn() || !crypto.hasBackupKey()) return;
        const credentials = await getCloudCredentials();
        if (!credentials) return;
        const now = Date.now();
        let settings: AccountSettings;
        try {
            settings = await fetchSettings(credentials.accountId);
        } catch (error) {
            console.error('Could not load account settings', error instanceof Error ? error.message : String(error));
            return;
        }

        if (premium) {
            try {
                await pullIfTimerDue(credentials, settings, now);
            } catch (error) {
                console.error('Automatic pull failed', error instanceof Error ? error.message : String(error));
            }
        }

        let pulledForCommit = false;
        try {
            const committed = await runAutoCommit(credentials.accountId, settings, now);
            if (committed && premium && settings.auto_pull_behaviour === 'on') {
                try {
                    await syncRemoteBackups(credentials);
                    pulledForCommit = true;
                } catch (error) {
                    console.error('Automatic pull failed', error instanceof Error ? error.message : String(error));
                }
            }
        } catch (error) {
            console.error('Automatic commit failed', error instanceof Error ? error.message : String(error));
        }

        if (!premium || now - lastFailureAt < RETRY_DELAY_MS) return;
        try {
            await pushIfDue(credentials, settings, now, pulledForCommit);
            lastFailureAt = 0;
        } catch (error) {
            lastFailureAt = now;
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
