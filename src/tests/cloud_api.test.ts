import * as cloud from '../libs/api/cloud';
import type {CloudCredentials} from '../libs/db/storage';

const sign = jest.fn((_message: Uint8Array, _context: Uint8Array) => new Uint8Array([0xcd]));
const freeDevice = jest.fn();
const freeLogin = jest.fn();
const freeRegistration = jest.fn();
const makeLogin = jest.fn(() => ({
    request: () => new Uint8Array([1]), finish: () => new Uint8Array([2]), free: freeLogin,
}));
const makeRegistration = jest.fn(() => ({
    request: () => new Uint8Array([3]), finish: () => new Uint8Array([4]), free: freeRegistration,
}));
const makeDevice = jest.fn(() => ({
    public_key: () => new Uint8Array([0xab]), sign, activate: jest.fn(), free: freeDevice,
}));
const accountId = '00000000-0000-4000-8000-000000000001';
const deviceId = '00000000-0000-4000-8000-000000000002';
const newDeviceId = '00000000-0000-4000-8000-000000000003';
const requestId = '00000000-0000-4000-8000-000000000004';
const proofToken = 'aa'.repeat(32);
const enrollmentProof = {enrollment: {version: 1 as const, account_id: accountId, device_id: newDeviceId,
    public_key: 'ab', nonce: 'cd', issued_at: 100, expires_at: 700}, signature: 'sig', mac: 'mac'};
const approvalProof = {approval: {version: 1 as const, account_id: accountId, request_id: requestId,
    enrollment_hash: 'hash', origin_device_id: deviceId, origin_public_key: 'ef', nonce: '01',
    issued_at: 200, expires_at: 800}, signature: 'apsig', mac: 'apmac'};

jest.mock('src/wasm/crypto/pkg/crypto.js', () => ({
    CloudDevice: jest.fn().mockImplementation(() => makeDevice()),
    CloudLogin: jest.fn().mockImplementation(() => makeLogin()),
    CloudRegistration: jest.fn().mockImplementation(() => makeRegistration()),
}), {virtual: true});
jest.mock('../libs/handlers/cryptography', () => ({
    uint8ArrayToHex: (value: Uint8Array) => Array.from(value, byte => byte.toString(16).padStart(2, '0')).join(''),
    generateSalt: () => new Uint8Array(16).fill(5),
    uuid: () => newDeviceId,
    public_key: () => new Uint8Array([0xef]),
    sign_message: (message: Uint8Array, context: Uint8Array) => sign(message, context),
    setPairingKey: jest.fn(),
}));
jest.mock('../libs/handlers/device_authorization', () => ({
    createEnrollmentProof: jest.fn(() => enrollmentProof),
    confirmationCode: jest.fn(() => '012345'),
    verifyApprovalProof: jest.fn(async () => undefined),
    verifyEnrollmentProof: jest.fn((proof: unknown) => (proof as {enrollment: unknown}).enrollment),
    verifyDeviceRequest: jest.fn(async (request: unknown) => request),
    createApprovalProof: jest.fn(async () => approvalProof),
}));
jest.mock('true-myth/result', () => ({
    err: (error: unknown) => ({isErr: true, error}),
    ok: (value: unknown) => ({isOk: true, value}),
}));

const crypto = jest.requireMock('../libs/handlers/cryptography');
const authorization = jest.requireMock('../libs/handlers/device_authorization');

const credentials: CloudCredentials = {
    accountId, deviceId, email: 'person@example.test',
    accountSalt: new Uint8Array(16).fill(1), deviceSalt: new Uint8Array(16).fill(2),
    publicKey: new Uint8Array([0xab]),
};

function reply(value: unknown, status = 200): Response {
    return new Response(value === undefined ? '' : JSON.stringify(value), {
        status, headers: {'Content-Type': 'application/json'},
    });
}

beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn();
    authorization.createEnrollmentProof.mockReturnValue(enrollmentProof);
    authorization.confirmationCode.mockReturnValue('012345');
    authorization.verifyApprovalProof.mockResolvedValue(undefined);
    authorization.verifyDeviceRequest.mockImplementation(async (request: unknown) => request);
    authorization.createApprovalProof.mockResolvedValue(approvalProof);
});

test('signup signs the exact body using the candidate device and never activates it', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({registration_id: 'reg', registration_response: 'aa'}));
    fetch.mockResolvedValueOnce(new Response('', {status: 200}));
    await cloud.signup('Person', new Uint8Array([9]), credentials);
    const [url, options] = fetch.mock.calls[1] as [URL, RequestInit];
    expect(url.pathname).toBe('/auth/signup');
    expect(JSON.parse(options.body as string)).toMatchObject({
        uuid: accountId, device_id: deviceId, registration_id: 'reg', registration_upload: '04',
    });
    expect(sign).toHaveBeenCalledWith(
        new TextEncoder().encode(options.body as string), new TextEncoder().encode('/auth/signup'),
    );
    expect(freeDevice).toHaveBeenCalledTimes(1);
    expect(freeRegistration).toHaveBeenCalledTimes(1);
});

test('password login sends an end-to-end enrollment proof and derives the code locally', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'approval_required', request_id: requestId, approval_methods: ['existing_device']}));
    const pending = await cloud.startLogin('person@example.test', new Uint8Array([9]));
    const [url, options] = fetch.mock.calls[2] as [URL, RequestInit];
    expect(url.pathname).toBe('/auth/cloud/session');
    expect(JSON.parse(options.body as string)).toEqual({
        proof_token: proofToken, device_id: newDeviceId, enrollment_proof: enrollmentProof,
    });
    expect(crypto.setPairingKey).toHaveBeenCalledWith(new Uint8Array([9]), new Uint8Array(16).fill(1));
    expect(authorization.createEnrollmentProof).toHaveBeenCalled();
    expect(authorization.confirmationCode).toHaveBeenCalledWith(enrollmentProof);
    expect(pending.code).toBe('012345');
    expect(pending.requestId).toBe(requestId);
    expect(pending.enrollmentProof).toBe(enrollmentProof);
    expect(freeLogin).toHaveBeenCalledTimes(1);
    pending.device.free();
});

test('a fresh login refuses the server word that the device is already authenticated', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'authenticated', user_id: accountId, device_id: newDeviceId}));
    await expect(cloud.startLogin('person@example.test', new Uint8Array([9])))
        .rejects.toThrow('Invalid cloud session response');
    expect(freeDevice).toHaveBeenCalledTimes(1);
});

test('the signup device accepts an authenticated session but a stranger may not', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'authenticated', user_id: newDeviceId, device_id: deviceId}));
    await expect(cloud.startLogin(credentials.email, new Uint8Array([9]), credentials))
        .rejects.toThrow('Invalid cloud session response');

    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'authenticated', user_id: accountId, device_id: deviceId}));
    const pending = await cloud.startLogin(credentials.email, new Uint8Array([9]), credentials);
    expect(pending.requestId).toBeUndefined();
    expect(pending.credentials.deviceId).toBe(deviceId);
    pending.device.free();
});

test('refuses an approval path without an existing device', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'approval_required', request_id: requestId, approval_methods: []}));
    await expect(cloud.startLogin('person@example.test', new Uint8Array([9])))
        .rejects.toThrow('No approved device is available to approve this login');
    expect(freeDevice).toHaveBeenCalledTimes(1);
});

test('approval status is only accepted with a verified end-to-end approval proof', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'approval_required', request_id: requestId, approval_methods: ['existing_device']}));
    const pending = await cloud.startLogin('person@example.test', new Uint8Array([9]));

    fetch.mockResolvedValueOnce(reply({status: 'pending'}));
    expect(await cloud.checkLogin(pending)).toBe('pending');

    fetch.mockResolvedValueOnce(reply({status: 'approved', user_id: accountId, device_id: newDeviceId, approval_proof: approvalProof}));
    expect(await cloud.checkLogin(pending)).toBe('approved');
    expect(authorization.verifyApprovalProof).toHaveBeenCalledWith(approvalProof, {
        accountId, requestId, enrollmentProof, ownPublicKey: 'ab', ownDeviceId: newDeviceId,
    });
    expect(pending.approval).toEqual(approvalProof);
    pending.device.free();

    // A server-only "approved" without a verifiable proof is rejected.
    authorization.verifyApprovalProof.mockRejectedValue(new Error('Device approval proof is missing'));
    const fetch2 = global.fetch as jest.Mock;
    fetch2.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch2.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch2.mockResolvedValueOnce(reply({status: 'approval_required', request_id: requestId, approval_methods: ['existing_device']}));
    fetch2.mockResolvedValueOnce(reply({status: 'approved', user_id: accountId, device_id: newDeviceId, approval_proof: null}));
    const forged = await cloud.startLogin('person@example.test', new Uint8Array([9]));
    await expect(cloud.checkLogin(forged)).rejects.toThrow('Device approval proof is missing');
    forged.device.free();
});

test('approval checks the confirmation code and sends an approval proof', async () => {
    const fetch = global.fetch as jest.Mock;
    const request = {
        request_id: requestId, device_id: newDeviceId, public_key: 'ab',
        created_at: '2027-01-01T00:00:00Z', expires_at: '2027-01-01T00:10:00Z',
        requested_at: 100,
        enrollment_proof: enrollmentProof,
    };
    await expect(cloud.approve(request, '999999', credentials)).rejects.toThrow('confirmation code');
    expect(authorization.createApprovalProof).not.toHaveBeenCalled();

    fetch.mockResolvedValueOnce(reply({status: 'approved'}));
    await cloud.approve(request, '012345', credentials);
    expect(authorization.confirmationCode).toHaveBeenCalledWith(enrollmentProof);
    expect(authorization.createApprovalProof).toHaveBeenCalledWith(credentials, requestId, enrollmentProof);
    const [url, options] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe(`/auth/cloud/device-requests/${requestId}/approve`);
    expect(JSON.parse(options.body as string)).toEqual({approval_proof: approvalProof});
    expect(JSON.parse(new Headers(options.headers).get('Authorization')!).public_key).toBe('ef');
    const [signed, context] = sign.mock.calls[0];
    expect(signed.slice(8)).toEqual(new TextEncoder().encode(options.body as string));
    expect(context).toEqual(new TextEncoder().encode(url.pathname));
});

test('enrollment signs both registration requests with the existing device', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({registration_id: 'reg', registration_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({status: 'enrolled'}));
    await cloud.enroll(new Uint8Array([9]));
    for (const [index, path] of ['/auth/cloud/verifier/start', '/auth/cloud/verifier/finish'].entries()) {
        const [url, options] = fetch.mock.calls[index] as [URL, RequestInit];
        expect(url.pathname).toBe(path);
        expect(JSON.parse(new Headers(options.headers).get('Authorization')!).public_key).toBe('ef');
        expect(sign).toHaveBeenCalledWith(expect.any(Uint8Array), new TextEncoder().encode(path));
    }
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({registration_id: 'reg', registration_upload: '04'});
    expect(freeRegistration).toHaveBeenCalledTimes(1);
});

test('enrollment does not report success for an unexpected server response', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({registration_id: 'reg', registration_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({status: 'pending'}));
    await expect(cloud.enroll(new Uint8Array([9]))).rejects.toThrow('Invalid cloud enrollment response');
});

test('does not link a provisional signup to a different account', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: newDeviceId, account_salt: Array(16).fill(1)}));
    await expect(cloud.startLogin(credentials.email, new Uint8Array([9]), credentials))
        .rejects.toThrow('The pending signup does not match this account');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(freeLogin).toHaveBeenCalledTimes(1);
});

test('frees login state and never creates a device when password proof fails', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    makeLogin.mockReturnValueOnce({
        request: () => new Uint8Array([1]),
        finish: () => { throw new Error('Password login failed'); },
        free: freeLogin,
    });
    await expect(cloud.startLogin(credentials.email, new Uint8Array([9])))
        .rejects.toThrow('Password login failed');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(makeDevice).not.toHaveBeenCalled();
    expect(freeLogin).toHaveBeenCalledTimes(1);
});

test('fetchAccount validates the subscription view', async () => {
    const fetch = global.fetch as jest.Mock;
    const freeSubscription = {premium: false, plan: null, paused: false, paused_remaining_seconds: 0, paid_until: null};
    fetch.mockResolvedValueOnce(reply({id: accountId, username: 'tester', verified: true, subscription: freeSubscription}));
    await expect(cloud.fetchAccount()).resolves.toMatchObject({username: 'tester'});

    fetch.mockResolvedValueOnce(reply({id: accountId, username: 'tester', verified: true, subscription: {premium: false}}));
    await expect(cloud.fetchAccount()).rejects.toThrow('Invalid account response');
});

test('convertSubscription and resumeSubscription sign POST requests and validate responses', async () => {
    const fetch = global.fetch as jest.Mock;
    const freeSubscription = {premium: false, plan: null, paused: false, paused_remaining_seconds: 0, paid_until: null};

    fetch.mockResolvedValueOnce(reply({...freeSubscription, premium: true, plan: 'sync collaborate', paid_until: '2027-02-01T00:00:00Z'}));
    const converted = await cloud.convertSubscription('synccollaborate');
    expect(converted.premium).toBe(true);
    expect(converted.plan).toBe('sync collaborate');
    const [url, options] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/payment/convert');
    expect(JSON.parse(options.body as string)).toEqual({to: 'synccollaborate'});

    fetch.mockResolvedValueOnce(reply({...freeSubscription, premium: true, plan: 'cloud sync', paid_until: '2027-02-01T00:00:00Z'}));
    const resumed = await cloud.resumeSubscription();
    expect(resumed.premium).toBe(true);
    const [url2, options2] = fetch.mock.calls[1] as [URL, RequestInit];
    expect(url2.pathname).toBe('/payment/resume');
    expect(options2.method).toBe('POST');
});
