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
}));
jest.mock('true-myth/result', () => ({
    err: (error: unknown) => ({isErr: true, error}),
    ok: (value: unknown) => ({isOk: true, value}),
}));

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

test('password login binds session, status and recovery to the candidate key', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'approval_required', request_id: requestId, code: '012345', approval_methods: ['existing_device', 'email']}));
    fetch.mockResolvedValueOnce(reply({status: 'pending'}));
    fetch.mockResolvedValueOnce(reply({status: 'email_sent'}));
    fetch.mockResolvedValueOnce(reply({status: 'approved', user_id: accountId, device_id: newDeviceId}));
    const pending = await cloud.startLogin('person@example.test', new Uint8Array([9]));
    expect(pending.code).toBe('012345');
    expect(await cloud.checkLogin(pending)).toBe('pending');
    await cloud.recover(pending);
    expect(await cloud.checkLogin(pending)).toBe('approved');
    for (const index of [2, 3, 4, 5]) {
        const [url, options] = fetch.mock.calls[index] as [URL, RequestInit];
        const headers = new Headers(options.headers);
        expect(JSON.parse(headers.get('Authorization')!).public_key).toBe('ab');
        expect(headers.get('x-signature')).toBe('cd');
        expect(sign).toHaveBeenCalledWith(expect.any(Uint8Array), new TextEncoder().encode(url.pathname));
    }
    expect(freeLogin).toHaveBeenCalledTimes(1);
    pending.device.free();
});

test('rejects approval for a different account and frees state on login errors', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'approval_required', request_id: requestId, code: '012345', approval_methods: ['existing_device']}));
    fetch.mockResolvedValueOnce(reply({status: 'approved', user_id: 'other', device_id: newDeviceId}));
    const pending = await cloud.startLogin('person@example.test', new Uint8Array([9]));
    await expect(cloud.checkLogin(pending)).rejects.toThrow('Device request approved');
    pending.device.free();

    fetch.mockResolvedValueOnce(reply({error: 'invalid_credentials'}, 401));
    await expect(cloud.startLogin('person@example.test', new Uint8Array([9]))).rejects.toThrow('invalid_credentials');
    expect(freeLogin).toHaveBeenCalledTimes(2);
});

test('approval targets the selected device request and signs its exact path', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({status: 'approved'}));
    await cloud.approve('request-id', '012345');
    const [url, options] = fetch.mock.calls[0] as [URL, RequestInit];
    expect(url.pathname).toBe('/auth/cloud/device-requests/request-id/approve');
    expect(JSON.parse(options.body as string)).toEqual({code: '012345'});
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

test('rejects an authenticated session for a different account', async () => {
    const fetch = global.fetch as jest.Mock;
    fetch.mockResolvedValueOnce(reply({login_id: 'login', credential_response: 'aa'}));
    fetch.mockResolvedValueOnce(reply({proof_token: proofToken, user_id: accountId, account_salt: Array(16).fill(1)}));
    fetch.mockResolvedValueOnce(reply({status: 'authenticated', user_id: newDeviceId, device_id: deviceId}));
    await expect(cloud.startLogin(credentials.email, new Uint8Array([9])))
        .rejects.toThrow('Invalid cloud session response');
    expect(freeDevice).toHaveBeenCalledTimes(1);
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
