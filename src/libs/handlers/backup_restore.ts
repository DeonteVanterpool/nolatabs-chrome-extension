import {ApiClient, BackupInfo, IncrementalBackup} from '../api/client';
import * as crypto from './cryptography';

const MAX_CHAIN = 512;
const MAX_PARTS = 256;
const MAX_PART_SIZE = 200_000;

export type BackupSections = Record<string, unknown>;

export type BackupChoice = {
    id: string;
    device_id: string | null;
    created: string;
    kind: 'incremental' | 'legacy';
};

export function legacyBackupId(version: BackupInfo): string {
    return `legacy:${version.device_id ?? 'unknown'}:${version.timestamp}`;
}

type BackupEnvelope = {
    version: 2;
    id: string;
    parentId: string | null;
    changes: BackupSections;
    removed?: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function reconstructBackup(
    client: ApiClient,
    versions: IncrementalBackup[],
    selectedId: string,
): Promise<BackupSections> {
    const indexed = new Map(versions.map(version => [version.id, version]));
    if (indexed.size !== versions.length) throw new Error('Duplicate backup identifiers');
    const chain: IncrementalBackup[] = [];
    const seen = new Set<string>();
    let id: string | null = selectedId;
    while (id !== null) {
        if (seen.has(id) || chain.length >= MAX_CHAIN) throw new Error('Invalid backup history');
        seen.add(id);
        const version = indexed.get(id);
        if (!version) throw new Error('A required backup version is missing');
        if (!Number.isInteger(version.part_count) || version.part_count < 1 || version.part_count > MAX_PARTS) {
            throw new Error('Invalid backup part count');
        }
        chain.push(version);
        id = version.parent_id;
    }

    const sections: BackupSections = Object.create(null);
    for (const version of chain.reverse()) {
        const chunks: Uint8Array[] = [];
        let length = 0;
        for (let part = 0; part < version.part_count; part++) {
            const result = await client.getIncrementalPart(version.id, part);
            if (result.isErr) throw new Error(`Could not download backup: ${result.error}`);
            if (!result.value.length || result.value.length > MAX_PART_SIZE) throw new Error('Invalid backup part');
            chunks.push(result.value);
            length += result.value.length;
        }
        const blob = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
            blob.set(chunk, offset);
            offset += chunk.length;
        }
        const plaintext = crypto.decryptBackup(blob);
        let decoded: unknown;
        try {
            decoded = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(plaintext));
        } finally {
            plaintext.fill(0);
        }
        if (!isRecord(decoded) || decoded.version !== 2 || decoded.id !== version.id ||
            decoded.parentId !== version.parent_id || !isRecord(decoded.changes) ||
            (decoded.removed !== undefined && (!Array.isArray(decoded.removed) ||
                !decoded.removed.every(value => typeof value === 'string')))) {
            throw new Error('Invalid or mismatched backup contents');
        }
        const envelope = decoded as BackupEnvelope;
        for (const name of envelope.removed ?? []) delete sections[name];
        Object.assign(sections, envelope.changes);
    }
    return sections;
}

export async function reconstructLegacyBackup(client: ApiClient, version: BackupInfo): Promise<BackupSections> {
    if (!version.device_id) throw new Error('This legacy backup has no device identifier');
    if (!Number.isInteger(version.parts) || version.parts < 1 || version.parts > MAX_PARTS) {
        throw new Error('Invalid legacy backup part count');
    }
    const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?$/.exec(version.timestamp);
    if (!match) throw new Error('Invalid legacy backup timestamp');
    const seconds = Date.parse(`${match[1]}Z`) / 1000;
    if (!Number.isFinite(seconds)) throw new Error('Invalid legacy backup timestamp');
    const nanos = Number((match[2] ?? '').padEnd(9, '0'));
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (let part = 0; part < version.parts; part++) {
        const result = await client.getBackup(seconds, nanos, part, version.device_id);
        if (result.isErr) throw new Error(`Could not download legacy backup: ${result.error}`);
        if (!result.value.length || result.value.length > MAX_PART_SIZE) throw new Error('Invalid legacy backup part');
        chunks.push(result.value);
        length += result.value.length;
    }
    const blob = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        blob.set(chunk, offset);
        offset += chunk.length;
    }
    const plaintext = crypto.decryptBackup(blob);
    let decoded: unknown;
    try {
        decoded = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(plaintext));
    } finally {
        plaintext.fill(0);
    }
    if (!isRecord(decoded) || decoded.version !== 1 || !isRecord(decoded.storage)) {
        throw new Error('Invalid legacy backup contents');
    }
    return {
        ...Object.fromEntries(Object.entries(decoded.storage).map(([name, value]) => [`storage:${name}`, value])),
        windowState: decoded.state,
        extensionStorage: decoded.extensionStorage,
    };
}
