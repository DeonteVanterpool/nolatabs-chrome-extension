import {CloudDevice, CloudLogin, CloudRegistration} from 'src/wasm/crypto/pkg/crypto.js';
import {defaultBaseUrl} from './client';
import * as crypto from '../handlers/cryptography';
import type {CloudCredentials} from '../db/storage';
import type {AccountInfo, DeviceInfo, SubscriptionStatus} from './client';
export type {AccountInfo, DeviceInfo, SubscriptionStatus} from './client';
import {
    ApprovalProof, EnrollmentProof, confirmationCode, createApprovalProof,
    createEnrollmentProof, verifyApprovalProof, verifyEnrollmentProof,
} from '../handlers/device_authorization';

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
    method?: string,
): Promise<T> {
    const url = new URL(path, defaultBaseUrl);
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const httpMethod = method ?? (payload === undefined ? 'GET' : 'POST');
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
        method: httpMethod,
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
    approvalMethods?: 'existing_device'[];
    enrollmentProof?: EnrollmentProof;
    /** The origin device's verified approval proof, persisted once approved. */
    approval?: ApprovalProof;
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
        // The pairing key authenticates device authorizations end to end; the
        // server never sees it.
        crypto.setPairingKey(password, accountSalt);
        const enrollmentProof = createEnrollmentProof(
            credentials.accountId, credentials.deviceId, device.public_key(),
            (message, context) => device!.sign(message, context),
        );
        const session = await request<{
            status: 'authenticated' | 'approval_required'; user_id?: string; device_id?: string; request_id?: string;
            approval_methods?: ('existing_device' | 'email')[];
        }>('/auth/cloud/session', {
            proof_token: finish.proof_token, device_id: credentials.deviceId, enrollment_proof: enrollmentProof,
        }, device);
        if (session.status === 'authenticated') {
            // Only the device that locally created the signup may accept the
            // server's word; a fresh login never does.
            if (!existing || session.user_id !== credentials.accountId || !validId(session.device_id)) {
                throw new Error('Invalid cloud session response');
            }
            credentials.deviceId = session.device_id;
        } else if (session.status !== 'approval_required' || !validId(session.request_id) ||
            !Array.isArray(session.approval_methods) ||
            session.approval_methods.some(method => method !== 'existing_device')) {
            throw new Error('Invalid cloud session response');
        } else if (!session.approval_methods.includes('existing_device')) {
            throw new Error('No approved device is available to approve this login');
        }
        const pending: PendingLogin = {
            device, credentials,
            requestId: session.request_id,
            code: session.status === 'approval_required' ? confirmationCode(enrollmentProof) : undefined,
            approvalMethods: session.approval_methods as 'existing_device'[] | undefined,
            enrollmentProof,
        };
        device = undefined;
        return pending;
    } finally {
        device?.free();
        login.free();
    }
}

export async function checkLogin(pending: PendingLogin): Promise<'pending' | 'approved'> {
    if (!pending.requestId || !pending.enrollmentProof) return 'approved';
    const status = await request<{status: string; user_id?: string; device_id?: string; approval_proof?: unknown}>(
        '/auth/cloud/request-status', {request_id: pending.requestId}, pending.device,
    );
    if (status.status === 'pending') return 'pending';
    if (status.status !== 'approved' || status.user_id !== pending.credentials.accountId ||
        status.device_id !== pending.credentials.deviceId) {
        throw new Error(`Device request ${status.status}`);
    }
    // The server's word is not enough: the approval must carry the origin
    // device's signature and pairing MAC over this exact enrollment.
    await verifyApprovalProof(status.approval_proof, {
        accountId: pending.credentials.accountId,
        requestId: pending.requestId,
        enrollmentProof: pending.enrollmentProof,
        ownPublicKey: hex(pending.credentials.publicKey),
        ownDeviceId: pending.credentials.deviceId,
    });
    pending.approval = status.approval_proof as ApprovalProof;
    return 'approved';
}

export type DeviceRequest = {
    request_id: string; device_id: string; public_key: string; created_at: string; expires_at: string;
    /** Unix seconds when the requesting device signed the request. */
    requested_at: number;
    enrollment_proof?: EnrollmentProof;
};

export async function listRequests(): Promise<DeviceRequest[]> {
    return request('/auth/cloud/device-requests', undefined, activeDevice);
}

/** Validates the subscription view returned by the payment endpoints. */
function validSubscription(value: unknown): value is SubscriptionStatus {
    if (typeof value !== 'object' || value === null) return false;
    const subscription = value as SubscriptionStatus;
    return typeof subscription.premium === 'boolean' &&
        (subscription.plan === null || subscription.plan === 'cloud sync' ||
            subscription.plan === 'sync collaborate') &&
        typeof subscription.paused === 'boolean' &&
        typeof subscription.paused_remaining_seconds === 'number' &&
        (subscription.paid_until === null || typeof subscription.paid_until === 'string');
}

/** The account profile reported by the authenticated API. */
export async function fetchAccount(): Promise<AccountInfo> {
    const account = await request<AccountInfo>('/auth/me', undefined, activeDevice);
    if (!validId(account.id) || typeof account.verified !== 'boolean' ||
        !(account.username === null || typeof account.username === 'string') ||
        !validSubscription(account.subscription)) {
        throw new Error('Invalid account response');
    }
    return account;
}

/** Every device on the account, with names defaulting to the device id. */
export async function listDevices(): Promise<DeviceInfo[]> {
    const devices = await request<unknown[]>('/devices', undefined, activeDevice);
    if (!Array.isArray(devices) || devices.some((device) => {
        const value = device as DeviceInfo;
        return typeof value !== 'object' || value === null ||
            !validId(value.device_id) || typeof value.public_key !== 'string' ||
            typeof value.name !== 'string';
    })) {
        throw new Error('Invalid devices response');
    }
    return devices as DeviceInfo[];
}

/** Renames a device on this account and returns the stored name. */
export async function renameDevice(deviceId: string, name: string): Promise<string> {
    if (!validId(deviceId)) throw new Error('Invalid device id');
    const result = await request<{name: unknown}>(
        `/devices/${encodeURIComponent(deviceId)}/name`, {name}, activeDevice, false, true, 'PUT',
    );
    if (typeof result?.name !== 'string') throw new Error('Invalid rename response');
    return result.name;
}

export type ConvertTarget = 'cloudsync' | 'synccollaborate' | 'free';

/** Converts remaining premium time between plans, or pauses ("free") it. */
export async function convertSubscription(to: ConvertTarget): Promise<import('./client').SubscriptionStatus> {
    const status = await request<import('./client').SubscriptionStatus>(
        '/payment/convert', {to}, activeDevice,
    );
    if (!validSubscription(status)) throw new Error('Invalid subscription response');
    return status;
}

/** Resumes paused premium with its banked time. */
export async function resumeSubscription(): Promise<import('./client').SubscriptionStatus> {
    const status = await request<import('./client').SubscriptionStatus>(
        '/payment/resume', {}, activeDevice, false, true, 'POST',
    );
    if (!validSubscription(status)) throw new Error('Invalid subscription response');
    return status;
}

/** The cloud state shown in the settings and status UI. */
export type CloudStatus = {
    connected: boolean;
    /** The linked account's (or pending signup's) email address. */
    email?: string;
    account?: AccountInfo;
    devices?: DeviceInfo[];
    ownDeviceId?: string;
    requests?: DeviceRequest[];
    /** A cloud signup is pending; the account is not linked yet. */
    signupPending?: boolean;
    /** The pending signup's email address has been verified. */
    signupVerified?: boolean;
};

/**
 * Verifies a pending device request against its enrollment proof and the
 * account's pairing key. Unverifiable requests are never shown or approved.
 */
export async function verifyDeviceRequest(request: DeviceRequest, accountId: string): Promise<DeviceRequest> {
    if (!validId(request.request_id) || !validId(request.device_id) ||
        typeof request.public_key !== 'string' || !request.enrollment_proof) {
        throw new Error('Invalid device request');
    }
    const enrollment = verifyEnrollmentProof(request.enrollment_proof, accountId);
    if (enrollment.device_id !== request.device_id ||
        enrollment.public_key.toLowerCase() !== request.public_key.toLowerCase()) {
        throw new Error('Device request fields do not match its proof');
    }
    return request;
}

/**
 * Approves a verified device request: checks the out-of-band confirmation
 * code, then sends an approval proof signed and MACed by this device.
 */
export async function approve(deviceRequest: DeviceRequest, code: string, credentials: CloudCredentials): Promise<void> {
    const verified = await verifyDeviceRequest(deviceRequest, credentials.accountId);
    if (!verified.enrollment_proof) throw new Error('Device request proof is missing');
    if (!/^\d{6}$/.test(code)) throw new Error('Enter the 6-digit confirmation code');
    if (code !== confirmationCode(verified.enrollment_proof)) {
        throw new Error('The confirmation code does not match this device request');
    }
    const proof = await createApprovalProof(credentials, verified.request_id, verified.enrollment_proof);
    await request(`/auth/cloud/device-requests/${encodeURIComponent(verified.request_id)}/approve`,
        {approval_proof: proof}, activeDevice);
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error && error.message === 'Password login failed') {
        return 'Incorrect email or password, or manual recovery is required.';
    }
    if (error instanceof CloudError) {
        if (error.status === 402) {
            return 'This requires a premium account. Upgrade in Settings → Subscription.';
        }
        const messages: Record<string, string> = {
            invalid_credentials: 'Incorrect email or password, or manual recovery is required.',
            email_unverified: 'Verify your email before logging in. A new verification email was sent.',
            email_unavailable: 'Email could not be sent. Please try again later.',
            rate_limited: 'Too many attempts. Please try again later.',
            verifier_exists: 'Cloud login is already enabled for this account.',
            cloud_auth_unavailable: 'Cloud login is not configured on the server.',
            invalid_proof: 'The device authorization proof could not be verified.',
        };
        return messages[error.code] ?? `Cloud request failed: ${error.code}`;
    }
    return error instanceof Error ? error.message : 'Cloud request failed';
}
