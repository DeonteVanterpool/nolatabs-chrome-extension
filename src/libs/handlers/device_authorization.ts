/**
 * End-to-end device authorization transcripts.
 *
 * Device enrollment is authorized by an existing device on the account, and
 * the server must not be able to fake either side of that exchange. Both
 * devices bind every exchange to a canonical transcript that is signed with
 * the device ML-DSA-87 key and MACed with a password-derived pairing key the
 * server never sees. The server can relay and store the proofs, but cannot
 * create or alter them. See documentation/data.md.
 *
 * Canonical encoding: every transcript is a sequence of fields; each field is
 * a big-endian u32 length followed by the raw bytes, with the domain tag first
 * and timestamps as 64-bit big-endian seconds. The backend
 * (src/logic/device_authorization.rs) implements the exact same encoding.
 */
import * as crypto from '../handlers/cryptography';

export const ENROLLMENT_DOMAIN = 'granolatabs-enrollment-v1';
export const APPROVAL_DOMAIN = 'granolatabs-origin-approval-v1';
export const SIGNATURE_CONTEXT = 'granolatabs-device-authorization-v1';

export const ENROLLMENT_TTL_SECS = 600;
export const APPROVAL_TTL_SECS = 600;
export const CLOCK_SKEW_SECS = 60;

/** ML-DSA-87 constants. */
const PUBLIC_KEY_BYTES = 2592;
const SIGNATURE_BYTES = 4627;
const MAC_BYTES = 32;
const NONCE_BYTES = 32;

const encoder = new TextEncoder();

export type EnrollmentTranscript = {
    version: 1;
    account_id: string;
    device_id: string;
    public_key: string;
    nonce: string;
    issued_at: number;
    expires_at: number;
};

export type EnrollmentProof = {
    enrollment: EnrollmentTranscript;
    signature: string;
    mac: string;
};

export type ApprovalTranscript = {
    version: 1;
    account_id: string;
    request_id: string;
    enrollment_hash: string;
    origin_device_id: string;
    origin_public_key: string;
    nonce: string;
    issued_at: number;
    expires_at: number;
};

export type ApprovalProof = {
    approval: ApprovalTranscript;
    signature: string;
    mac: string;
};

export type OriginDevice = {
    accountId: string;
    deviceId: string;
    publicKey: Uint8Array;
};

export function isUuid(value: unknown): value is string {
    return typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function isHex(value: unknown, bytes: number): value is string {
    return typeof value === 'string' &&
        new RegExp(`^[0-9a-f]{${bytes * 2}}$`, 'i').test(value);
}

function hexBytes(value: string): Uint8Array {
    return Uint8Array.from(value.match(/../g)!, byte => parseInt(byte, 16));
}

function timestampField(value: number): Uint8Array {
    const stamp = new Uint8Array(8);
    new DataView(stamp.buffer).setBigUint64(0, BigInt(value), false);
    return lengthField(stamp);
}

function lengthField(bytes: Uint8Array): Uint8Array {
    const field = new Uint8Array(4 + bytes.length);
    new DataView(field.buffer).setUint32(0, bytes.length, false);
    field.set(bytes, 4);
    return field;
}

function concat(parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function uuidBytes(uuid: string): Uint8Array {
    return encoder.encode(uuid.toLowerCase());
}

function validTimes(issuedAt: number, expiresAt: number): boolean {
    return Number.isInteger(issuedAt) && issuedAt > 0 &&
        Number.isInteger(expiresAt) && expiresAt > issuedAt &&
        expiresAt - issuedAt <= 3600;
}

function validateEnrollment(transcript: unknown): asserts transcript is EnrollmentTranscript {
    const t = transcript as EnrollmentTranscript;
    if (!t || typeof t !== 'object' || t.version !== 1 ||
        !isUuid(t.account_id) || !isUuid(t.device_id) ||
        !isHex(t.public_key, PUBLIC_KEY_BYTES) || !isHex(t.nonce, NONCE_BYTES) ||
        !validTimes(t.issued_at, t.expires_at)) {
        throw new Error('Invalid enrollment transcript');
    }
}

function validateApproval(transcript: unknown): asserts transcript is ApprovalTranscript {
    const t = transcript as ApprovalTranscript;
    if (!t || typeof t !== 'object' || t.version !== 1 ||
        !isUuid(t.account_id) || !isUuid(t.request_id) ||
        !isHex(t.enrollment_hash, 32) || !isUuid(t.origin_device_id) ||
        !isHex(t.origin_public_key, PUBLIC_KEY_BYTES) || !isHex(t.nonce, NONCE_BYTES) ||
        !validTimes(t.issued_at, t.expires_at)) {
        throw new Error('Invalid approval transcript');
    }
}

function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

/** The canonical byte encoding of an enrollment transcript. */
export function enrollmentTranscriptBytes(transcript: EnrollmentTranscript): Uint8Array {
    validateEnrollment(transcript);
    return concat([
        lengthField(encoder.encode(ENROLLMENT_DOMAIN)),
        lengthField(uuidBytes(transcript.account_id)),
        lengthField(uuidBytes(transcript.device_id)),
        lengthField(hexBytes(transcript.public_key)),
        lengthField(hexBytes(transcript.nonce)),
        timestampField(transcript.issued_at),
        timestampField(transcript.expires_at),
    ]);
}

/** The canonical byte encoding of an approval transcript. */
export function approvalTranscriptBytes(transcript: ApprovalTranscript): Uint8Array {
    validateApproval(transcript);
    return concat([
        lengthField(encoder.encode(APPROVAL_DOMAIN)),
        lengthField(uuidBytes(transcript.account_id)),
        lengthField(uuidBytes(transcript.request_id)),
        lengthField(hexBytes(transcript.enrollment_hash)),
        lengthField(uuidBytes(transcript.origin_device_id)),
        lengthField(hexBytes(transcript.origin_public_key)),
        lengthField(hexBytes(transcript.nonce)),
        timestampField(transcript.issued_at),
        timestampField(transcript.expires_at),
    ]);
}

export async function enrollmentHash(transcript: EnrollmentTranscript): Promise<string> {
    return crypto.uint8ArrayToHex(await crypto.sha2Hash(enrollmentTranscriptBytes(transcript)));
}

/**
 * Builds the new device's enrollment proof: the enrollment transcript, its
 * device signature, and the pairing-key MAC. The pairing key must be set.
 */
export function createEnrollmentProof(
    accountId: string,
    deviceId: string,
    publicKey: Uint8Array,
    sign: (message: Uint8Array, context: Uint8Array) => Uint8Array,
): EnrollmentProof {
    const issuedAt = nowSeconds();
    const expiresAt = issuedAt + ENROLLMENT_TTL_SECS;
    const enrollment: EnrollmentTranscript = {
        version: 1,
        account_id: accountId,
        device_id: deviceId,
        public_key: crypto.uint8ArrayToHex(publicKey),
        nonce: crypto.uint8ArrayToHex(crypto.generateSalt(NONCE_BYTES)),
        issued_at: issuedAt,
        expires_at: expiresAt,
    };
    const bytes = enrollmentTranscriptBytes(enrollment);
    const context = encoder.encode(SIGNATURE_CONTEXT);
    return {
        enrollment,
        signature: crypto.uint8ArrayToHex(sign(bytes, context)),
        mac: crypto.uint8ArrayToHex(crypto.pairingMac(bytes)),
    };
}

/**
 * The six-digit out-of-band confirmation code for an enrollment, derived from
 * the pairing key and the transcript. It is a UI confirmation only and is
 * never sent to the server.
 */
export function confirmationCode(proof: EnrollmentProof): string {
    return crypto.pairingConfirmationCode(enrollmentTranscriptBytes(proof.enrollment));
}

/**
 * Verifies the new device's enrollment proof before it is shown or approved.
 * A proof the server invented or altered fails the pairing MAC or the device
 * signature.
 */
export function verifyEnrollmentProof(proof: unknown, accountId: string): EnrollmentTranscript {
    if (!proof || typeof proof !== 'object') throw new Error('Device request proof is missing');
    const p = proof as EnrollmentProof;
    if (!p.enrollment || typeof p.enrollment !== 'object') throw new Error('Device request proof is missing');
    validateEnrollment(p.enrollment);
    if (p.enrollment.account_id !== accountId) {
        throw new Error('Device request is for a different account');
    }
    if (!isHex(p.signature, SIGNATURE_BYTES) || !isHex(p.mac, MAC_BYTES)) {
        throw new Error('Device request proof is malformed');
    }
    const bytes = enrollmentTranscriptBytes(p.enrollment);
    if (!crypto.verifyPairingMac(bytes, hexBytes(p.mac))) {
        throw new Error('Device request is not authenticated by the account password');
    }
    const context = encoder.encode(SIGNATURE_CONTEXT);
    if (!crypto.verifyDeviceSignature(hexBytes(p.enrollment.public_key), bytes, hexBytes(p.signature), context)) {
        throw new Error('Device request signature is invalid');
    }
    const now = nowSeconds();
    if (p.enrollment.issued_at > now + CLOCK_SKEW_SECS) {
        throw new Error('Device request comes from the future');
    }
    if (p.enrollment.expires_at < now - CLOCK_SKEW_SECS) {
        throw new Error('Device request has expired');
    }
    return p.enrollment;
}

/**
 * Builds the existing device's approval proof: the approval transcript, the
 * origin device signature, and the pairing-key MAC. The pairing key must be
 * set and the enrollment proof must already be verified.
 */
export async function createApprovalProof(
    origin: OriginDevice,
    requestId: string,
    enrollmentProof: EnrollmentProof,
): Promise<ApprovalProof> {
    const issuedAt = nowSeconds();
    const expiresAt = issuedAt + APPROVAL_TTL_SECS;
    const approval: ApprovalTranscript = {
        version: 1,
        account_id: origin.accountId,
        request_id: requestId,
        enrollment_hash: await enrollmentHash(enrollmentProof.enrollment),
        origin_device_id: origin.deviceId,
        origin_public_key: crypto.uint8ArrayToHex(origin.publicKey),
        nonce: crypto.uint8ArrayToHex(crypto.generateSalt(NONCE_BYTES)),
        issued_at: issuedAt,
        expires_at: expiresAt,
    };
    const bytes = approvalTranscriptBytes(approval);
    const context = encoder.encode(SIGNATURE_CONTEXT);
    return {
        approval,
        signature: crypto.uint8ArrayToHex(crypto.sign_message(bytes, context)),
        mac: crypto.uint8ArrayToHex(crypto.pairingMac(bytes)),
    };
}

/**
 * Verifies the origin device's approval proof before the new device accepts
 * itself as authorized. Rejects approvals that are not bound to this exact
 * enrollment, that were not signed by a different device key, or that the
 * server might have forged (no valid pairing MAC).
 */
export async function verifyApprovalProof(
    proof: unknown,
    options: {
        accountId: string;
        requestId: string;
        enrollmentProof: EnrollmentProof;
        ownPublicKey: string;
        ownDeviceId: string;
    },
): Promise<ApprovalTranscript> {
    if (!proof || typeof proof !== 'object') throw new Error('Device approval proof is missing');
    const p = proof as ApprovalProof;
    if (!p.approval || typeof p.approval !== 'object') throw new Error('Device approval proof is missing');
    validateApproval(p.approval);
    if (p.approval.account_id !== options.accountId || p.approval.request_id !== options.requestId) {
        throw new Error('Device approval is for a different request');
    }
    if (p.approval.origin_public_key.toLowerCase() === options.ownPublicKey.toLowerCase() ||
        p.approval.origin_device_id === options.ownDeviceId) {
        throw new Error('Device approval did not come from another device');
    }
    if (p.approval.enrollment_hash.toLowerCase() !== await enrollmentHash(options.enrollmentProof.enrollment)) {
        throw new Error('Device approval does not match this device request');
    }
    if (!isHex(p.signature, SIGNATURE_BYTES) || !isHex(p.mac, MAC_BYTES)) {
        throw new Error('Device approval proof is malformed');
    }
    const bytes = approvalTranscriptBytes(p.approval);
    if (!crypto.verifyPairingMac(bytes, hexBytes(p.mac))) {
        throw new Error('Device approval is not authenticated by the account password');
    }
    const context = encoder.encode(SIGNATURE_CONTEXT);
    if (!crypto.verifyDeviceSignature(hexBytes(p.approval.origin_public_key), bytes, hexBytes(p.signature), context)) {
        throw new Error('Device approval signature is invalid');
    }
    const now = nowSeconds();
    if (p.approval.issued_at > now + CLOCK_SKEW_SECS) {
        throw new Error('Device approval comes from the future');
    }
    if (p.approval.expires_at < now - CLOCK_SKEW_SECS) {
        throw new Error('Device approval has expired');
    }
    return p.approval;
}
