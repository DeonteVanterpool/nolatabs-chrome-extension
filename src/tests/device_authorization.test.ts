import {
    SIGNATURE_CONTEXT, approvalTranscriptBytes, confirmationCode, createApprovalProof,
    createEnrollmentProof, enrollmentTranscriptBytes, verifyApprovalProof, verifyEnrollmentProof,
    type ApprovalProof, type ApprovalTranscript, type EnrollmentProof, type EnrollmentTranscript,
} from '../libs/handlers/device_authorization';

jest.mock('../libs/handlers/cryptography', () => ({
    uint8ArrayToHex: (value: Uint8Array) => Buffer.from(value).toString('hex'),
    generateSalt: (length = 16) => new Uint8Array(length).fill(0x55),
    pairingMac: jest.fn(() => new Uint8Array(32).fill(0x11)),
    verifyPairingMac: jest.fn(() => true),
    pairingConfirmationCode: jest.fn(() => '654321'),
    verifyDeviceSignature: jest.fn(() => true),
    sign_message: jest.fn(() => new Uint8Array([0x99])),
    sha2Hash: jest.fn(async (data: Uint8Array) =>
        new Uint8Array(require('crypto').createHash('sha256').update(data).digest())),
}));

const crypto = jest.requireMock('../libs/handlers/cryptography');
const accountId = '00000000-0000-4000-8000-000000000001';
const deviceId = '00000000-0000-4000-8000-000000000002';
const originId = '00000000-0000-4000-8000-000000000003';
const requestId = '00000000-0000-4000-8000-000000000004';
const publicKey = new Uint8Array(2592).fill(0xab);
const publicKeyHex = 'ab'.repeat(2592);
const originKeyHex = 'cd'.repeat(2592);
const nonceHex = '01'.repeat(32);

function transcript(): EnrollmentTranscript {
    const now = nowSeconds();
    return {
        version: 1,
        account_id: accountId,
        device_id: deviceId,
        public_key: publicKeyHex,
        nonce: nonceHex,
        issued_at: now - 10,
        expires_at: now + 500,
    };
}

function enrollmentProof(): EnrollmentProof {
    return {
        enrollment: transcript(),
        signature: 'ef'.repeat(4627),
        mac: 'ab'.repeat(32),
    };
}

function approval(): ApprovalTranscript {
    const now = nowSeconds();
    return {
        version: 1,
        account_id: accountId,
        request_id: requestId,
        enrollment_hash: '22'.repeat(32),
        origin_device_id: originId,
        origin_public_key: originKeyHex,
        nonce: nonceHex,
        issued_at: now - 10,
        expires_at: now + 500,
    };
}

function approvalProof(): ApprovalProof {
    return {approval: approval(), signature: 'fe'.repeat(4627), mac: 'ba'.repeat(32)};
}

/** Independent reference implementation of the canonical encoding. */
function referenceEnrollment(t: EnrollmentTranscript): Uint8Array {
    const parts: Uint8Array[] = [];
    const encoder = new TextEncoder();
    for (const bytes of [
        encoder.encode('granolatabs-enrollment-v1'),
        encoder.encode(t.account_id.toLowerCase()),
        encoder.encode(t.device_id.toLowerCase()),
        Uint8Array.from(t.public_key.match(/../g)!, byte => parseInt(byte, 16)),
        Uint8Array.from(t.nonce.match(/../g)!, byte => parseInt(byte, 16)),
    ]) {
        const field = new Uint8Array(4 + bytes.length);
        new DataView(field.buffer).setUint32(0, bytes.length, false);
        field.set(bytes, 4);
        parts.push(field);
    }
    for (const stamp of [t.issued_at, t.expires_at]) {
        const field = new Uint8Array(12);
        new DataView(field.buffer).setUint32(0, 8, false);
        new DataView(field.buffer).setBigUint64(4, BigInt(stamp), false);
        parts.push(field);
    }
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

function nowSeconds(): number {
    return Math.floor(Date.now() / 1000);
}

beforeEach(() => {
    jest.clearAllMocks();
    crypto.pairingMac.mockReturnValue(new Uint8Array(32).fill(0x11));
    crypto.verifyPairingMac.mockReturnValue(true);
    crypto.verifyDeviceSignature.mockReturnValue(true);
    crypto.pairingConfirmationCode.mockReturnValue('654321');
    crypto.sign_message.mockReturnValue(new Uint8Array([0x99]));
});

test('enrollment transcripts encode to the shared canonical format', () => {
    const bytes = enrollmentTranscriptBytes(transcript());
    expect(Buffer.from(bytes).equals(Buffer.from(referenceEnrollment(transcript())))).toBe(true);
});

test('verifies a valid enrollment proof and rejects tampered ones', () => {
    const valid = enrollmentProof();
    expect(verifyEnrollmentProof(valid, accountId)).toEqual(valid.enrollment);

    expect(() => verifyEnrollmentProof(enrollmentProof(), '00000000-0000-4000-8000-000000000009'))
        .toThrow('different account');

    const tamperedMac = enrollmentProof();
    tamperedMac.mac = 'cd'.repeat(32);
    crypto.verifyPairingMac.mockReturnValue(false);
    expect(() => verifyEnrollmentProof(tamperedMac, accountId))
        .toThrow('not authenticated by the account password');

    const tamperedSignature = enrollmentProof();
    crypto.verifyPairingMac.mockReturnValue(true);
    crypto.verifyDeviceSignature.mockReturnValue(false);
    expect(() => verifyEnrollmentProof(tamperedSignature, accountId))
        .toThrow('signature is invalid');

    const expired = enrollmentProof();
    expired.enrollment.expires_at = nowSeconds() - 1000;
    expired.enrollment.issued_at = expired.enrollment.expires_at - 600;
    crypto.verifyDeviceSignature.mockReturnValue(true);
    expect(() => verifyEnrollmentProof(expired, accountId)).toThrow('expired');

    const future = enrollmentProof();
    future.enrollment.issued_at = nowSeconds() + 3600;
    future.enrollment.expires_at = future.enrollment.issued_at + 600;
    expect(() => verifyEnrollmentProof(future, accountId)).toThrow('future');
});

test('creates an enrollment proof signed and MACed over the canonical transcript', () => {
    const sign = jest.fn(() => new Uint8Array([0x99]));
    const proof = createEnrollmentProof(accountId, deviceId, publicKey, sign);
    expect(proof.enrollment.account_id).toBe(accountId);
    expect(proof.enrollment.public_key).toBe(publicKeyHex);
    expect(proof.enrollment.expires_at - proof.enrollment.issued_at).toBe(600);
    const expectedBytes = enrollmentTranscriptBytes(proof.enrollment);
    expect(sign).toHaveBeenCalledWith(expectedBytes, new TextEncoder().encode(SIGNATURE_CONTEXT));
    expect(crypto.pairingMac).toHaveBeenCalledWith(expectedBytes);
    expect(proof.mac).toBe('11'.repeat(32));
});

test('derives the confirmation code from the canonical transcript', () => {
    const proof = enrollmentProof();
    expect(confirmationCode(proof)).toBe('654321');
    expect(crypto.pairingConfirmationCode)
        .toHaveBeenCalledWith(enrollmentTranscriptBytes(proof.enrollment));
});

test('creates an approval proof over the enrollment hash', async () => {
    const proof = createEnrollmentProof(accountId, deviceId, publicKey, jest.fn(() => new Uint8Array([1])));
    const origin = {accountId, deviceId: originId, publicKey: new Uint8Array(2592).fill(0xcd)};
    const created = await createApprovalProof(origin, requestId, proof);
    expect(created.approval.origin_device_id).toBe(originId);
    expect(created.approval.origin_public_key).toBe(originKeyHex);
    const expectedHash = require('crypto').createHash('sha256')
        .update(Buffer.from(enrollmentTranscriptBytes(proof.enrollment))).digest('hex');
    expect(created.approval.enrollment_hash).toBe(expectedHash);
    const expectedBytes = approvalTranscriptBytes(created.approval);
    expect(crypto.sign_message).toHaveBeenCalledWith(expectedBytes, new TextEncoder().encode(SIGNATURE_CONTEXT));
    expect(crypto.pairingMac).toHaveBeenCalledWith(expectedBytes);
});

test('a malicious server cannot forge an approval', async () => {
    const proof = enrollmentProof();
    const options = {
        accountId,
        requestId,
        enrollmentProof: proof,
        ownPublicKey: publicKeyHex,
        ownDeviceId: deviceId,
    };
    crypto.sha2Hash.mockImplementation(async (data: Uint8Array) =>
        new Uint8Array(require('crypto').createHash('sha256').update(data).digest()));
    const valid = approvalProof();
    const expectedHash = require('crypto').createHash('sha256')
        .update(Buffer.from(enrollmentTranscriptBytes(proof.enrollment))).digest('hex');
    valid.approval.enrollment_hash = expectedHash;
    await expect(verifyApprovalProof(valid, options)).resolves.toEqual(valid.approval);

    // Bound to a different request.
    const otherRequest = approvalProof();
    otherRequest.approval.enrollment_hash = expectedHash;
    otherRequest.approval.request_id = '00000000-0000-4000-8000-000000000009';
    await expect(verifyApprovalProof(otherRequest, options)).rejects.toThrow('different request');

    // The new device "approving" itself.
    const selfApproval = approvalProof();
    selfApproval.approval.enrollment_hash = expectedHash;
    selfApproval.approval.origin_public_key = publicKeyHex;
    selfApproval.approval.origin_device_id = deviceId;
    await expect(verifyApprovalProof(selfApproval, options)).rejects.toThrow('another device');

    // Enrollment mismatch (e.g. a substituted device key).
    const mismatch = approvalProof();
    mismatch.approval.enrollment_hash = '00'.repeat(32);
    await expect(verifyApprovalProof(mismatch, options)).rejects.toThrow('does not match this device request');

    // No pairing MAC: a server forgery.
    const forged = approvalProof();
    forged.approval.enrollment_hash = expectedHash;
    crypto.verifyPairingMac.mockReturnValue(false);
    await expect(verifyApprovalProof(forged, options))
        .rejects.toThrow('not authenticated by the account password');
    crypto.verifyPairingMac.mockReturnValue(true);

    // Signature from a key the origin does not hold.
    const badSignature = approvalProof();
    badSignature.approval.enrollment_hash = expectedHash;
    crypto.verifyDeviceSignature.mockReturnValue(false);
    await expect(verifyApprovalProof(badSignature, options)).rejects.toThrow('signature is invalid');
});
