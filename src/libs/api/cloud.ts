import {CloudDevice, CloudLogin, CloudRegistration} from 'src/wasm/crypto/pkg/crypto.js';
import {defaultBaseUrl} from './client';
import * as crypto from '../handlers/cryptography';
import type {CloudCredentials} from '../db/storage';

type SigningDevice = {
    public_key(): Uint8Array;
    sign(message: Uint8Array, context: Uint8Array): Uint8Array;
};

const activeDevice: SigningDevice = {
    public_key: crypto.public_key,
    sign: (message, context) => crypto.sign_message(message, context),
};

const encoder = new TextEncoder();
const hex = crypto.uint8ArrayToHex;

function bytes(value: string): Uint8Array {
    if (!/^(?:[0-9a-f]{2})+$/i.test(value)) throw new Error('Invalid cloud response');
    return Uint8Array.from(value.match(/../g)!, byte => parseInt(byte, 16));
}

class CloudError extends Error {
    constructor(readonly status: number, readonly code: string) {
        super(code);
    }
}

function validId(value: unknown): value is string {
    return typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

async function request<T>(
    path: string,
    body?: object,
    signer?: SigningDevice,
    bodyOnly = false,
    parseJson = true,
): Promise<T> {
    const url = new URL(path, defaultBaseUrl);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const content = encoder.encode(payload ?? '');
    const headers = new Headers();
    if (payload !== undefined) headers.set('Content-Type', 'application/json');
    if (signer) {
        let signed: Uint8Array = content;
        if (!bodyOnly) {
            const timestamp = Math.floor(Date.now() / 1000);
            headers.set('Authorization', JSON.stringify({public_key: hex(signer.public_key()), timestamp}));
            signed = new Uint8Array(8 + content.length);
            new DataView(signed.buffer).setBigInt64(0, BigInt(timestamp), false);
            signed.set(content, 8);
        }
        headers.set('x-signature', hex(signer.sign(signed, encoder.encode(url.pathname))));
    }
    const response = await fetch(url, {
        method: payload === undefined ? 'GET' : 'POST',
        headers,
        ...(payload === undefined ? {} : {body: payload}),
        cache: 'no-store',
    });
    if (!response.ok) {
        let code = `HTTP ${response.status}`;
        const contentType = response.headers.get('content-type') ?? '';
        if (contentType.includes('application/json')) {
            const error: {error?: unknown} = await response.json();
            if (typeof error.error === 'string') code = error.error;
        }
        throw new CloudError(response.status, code);
    }
    if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T;
    const text = await response.text();
    return text ? (parseJson ? JSON.parse(text) as T : text as T) : undefined as T;
}

async function register(password: Uint8Array, enrollment = false) {
    const registration = new CloudRegistration(password);
    try {
        const start = await request<{registration_id: string; registration_response: string}>(
            enrollment ? '/auth/cloud/verifier/start' : '/auth/cloud/registration/start',
            {registration_request: hex(registration.request())},
            enrollment ? activeDevice : undefined,
        );
        return {
            registration_id: start.registration_id,
            registration_upload: hex(registration.finish(bytes(start.registration_response))),
        };
    } finally {
        registration.free();
    }
}

export async function enroll(password: Uint8Array): Promise<void> {
    const registration = await register(password, true);
    const result = await request<{status: string}>('/auth/cloud/verifier/finish', registration, activeDevice);
    if (result?.status !== 'enrolled') throw new Error('Invalid cloud enrollment response');
}

export async function signup(username: string, password: Uint8Array, credentials: CloudCredentials): Promise<void> {
    const {email, accountSalt, deviceSalt} = credentials;
    const device = new CloudDevice(password, accountSalt, deviceSalt);
    try {
        if (hex(device.public_key()) !== hex(credentials.publicKey)) {
            throw new Error('Pending signup does not match your password');
        }
        const registration = await register(password);
        await request('/auth/signup', {
            username, email, account_salt: Array.from(accountSalt),
            uuid: credentials.accountId, device_id: credentials.deviceId,
            public_key: hex(credentials.publicKey), timestamp: Math.floor(Date.now() / 1000),
            ...registration,
        }, device, true, false);
    } finally {
        device.free();
    }
}

export type PendingLogin = {
    device: CloudDevice;
    credentials: CloudCredentials;
    requestId?: string;
    code?: string;
    approvalMethods?: ('existing_device' | 'email')[];
};

export async function startLogin(email: string, password: Uint8Array, existing?: CloudCredentials): Promise<PendingLogin> {
    const login = new CloudLogin(password);
    let device: CloudDevice | undefined;
    try {
        const start = await request<{login_id: string; credential_response: string}>(
            '/auth/cloud/login/start', {email, credential_request: hex(login.request())},
        );
        const finish = await request<{proof_token: string; user_id: string; account_salt: number[]}>(
            '/auth/cloud/login/finish', {
                login_id: start.login_id,
                credential_finalization: hex(login.finish(bytes(start.credential_response))),
            },
        );
        if (!validId(finish.user_id) || typeof finish.proof_token !== 'string' || !/^[0-9a-f]{64}$/i.test(finish.proof_token)) {
            throw new Error('Invalid cloud login response');
        }
        if (!Array.isArray(finish.account_salt) || finish.account_salt.length !== 16 ||
            finish.account_salt.some(value => !Number.isInteger(value) || value < 0 || value > 255)) {
            throw new Error('Invalid account salt');
        }
        const accountSalt = Uint8Array.from(finish.account_salt);
        if (existing && (existing.accountId !== finish.user_id || hex(existing.accountSalt) !== hex(accountSalt))) {
            throw new Error('The pending signup does not match this account');
        }
        const deviceSalt = existing?.deviceSalt ?? crypto.generateSalt();
        device = new CloudDevice(password, accountSalt, deviceSalt);
        if (existing && hex(existing.publicKey) !== hex(device.public_key())) {
            throw new Error('The pending signup does not match your password');
        }
        const credentials: CloudCredentials = {
            email, accountId: finish.user_id, deviceId: existing?.deviceId ?? crypto.uuid(), accountSalt,
            deviceSalt, publicKey: device.public_key(),
        };
        const session = await request<{
            status: 'authenticated' | 'approval_required'; user_id?: string; device_id?: string; request_id?: string;
            code?: string; approval_methods?: ('existing_device' | 'email')[];
        }>('/auth/cloud/session', {proof_token: finish.proof_token, device_id: credentials.deviceId}, device);
        if (session.status === 'authenticated' && session.user_id === credentials.accountId && validId(session.device_id)) {
            credentials.deviceId = session.device_id;
        } else if (session.status !== 'approval_required' || !validId(session.request_id) ||
            !/^\d{6}$/.test(session.code ?? '') || !Array.isArray(session.approval_methods) ||
            session.approval_methods.some(method => method !== 'existing_device' && method !== 'email')) {
            throw new Error('Invalid cloud session response');
        }
        const pending = {
            device, credentials, requestId: session.request_id, code: session.code,
            approvalMethods: session.approval_methods,
        };
        device = undefined;
        return pending;
    } finally {
        device?.free();
        login.free();
    }
}

export async function checkLogin(pending: PendingLogin): Promise<'pending' | 'approved'> {
    if (!pending.requestId) return 'approved';
    const status = await request<{status: string; user_id?: string; device_id?: string}>(
        '/auth/cloud/request-status', {request_id: pending.requestId}, pending.device,
    );
    if (status.status === 'pending') return 'pending';
    if (status.status !== 'approved' || status.user_id !== pending.credentials.accountId ||
        status.device_id !== pending.credentials.deviceId) {
        throw new Error(`Device request ${status.status}`);
    }
    return 'approved';
}

export async function recover(pending: PendingLogin): Promise<void> {
    if (!pending.requestId) throw new Error('No pending device request');
    await request('/auth/cloud/recovery/start', {request_id: pending.requestId}, pending.device);
}

export type DeviceRequest = {
    request_id: string; device_id: string; public_key: string; created_at: string; expires_at: string;
};

export async function listRequests(): Promise<DeviceRequest[]> {
    return request('/auth/cloud/device-requests', undefined, activeDevice);
}

export async function approve(requestId: string, code: string): Promise<void> {
    await request(`/auth/cloud/device-requests/${encodeURIComponent(requestId)}/approve`, {code}, activeDevice);
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error && error.message === 'Password login failed') {
        return 'Incorrect email or password, or manual recovery is required.';
    }
    if (error instanceof CloudError) {
        const messages: Record<string, string> = {
            invalid_credentials: 'Incorrect email or password, or manual recovery is required.',
            email_unverified: 'Verify your email before logging in. A new verification email was sent.',
            email_unavailable: 'Email could not be sent. Please try again later.',
            rate_limited: 'Too many attempts. Please try again later.',
            verifier_exists: 'Cloud login is already enabled for this account.',
            cloud_auth_unavailable: 'Cloud login is not configured on the server.',
            recovery_unavailable: 'Email recovery is not available.',
        };
        return messages[error.code] ?? `Cloud request failed: ${error.code}`;
    }
    return error instanceof Error ? error.message : 'Cloud request failed';
}
