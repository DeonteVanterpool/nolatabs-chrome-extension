import {restoreCloudDevice} from '../libs/handlers/cryptography';
import type {CloudCredentials, MlsSnapshot} from '../libs/db/storage';

jest.mock('src/wasm/crypto/pkg/crypto.js', () => ({
    CloudDevice: jest.fn(),
    load_storage: jest.fn(),
}), {virtual: true});

const wasm = jest.requireMock('src/wasm/crypto/pkg/crypto.js');
const publicKey = new Uint8Array([1, 2, 3]);
const credentials: CloudCredentials = {
    accountId: 'account',
    deviceId: 'device',
    email: 'person@example.test',
    accountSalt: new Uint8Array(16),
    deviceSalt: new Uint8Array(16),
    publicKey,
};
const snapshot: MlsSnapshot = {
    ciphertext: new Uint8Array([4]),
    nonce: new Uint8Array(12),
    publicKey,
    identity: new Uint8Array([5]),
};

beforeEach(() => {
    jest.clearAllMocks();
});

test('restores encrypted MLS state for the matching device', () => {
    const device = {public_key: () => publicKey, activate: jest.fn(), free: jest.fn()};
    wasm.CloudDevice.mockImplementation(() => device);

    restoreCloudDevice(new Uint8Array([9]), credentials, snapshot);

    expect(wasm.load_storage).toHaveBeenCalledWith(
        snapshot.ciphertext, snapshot.nonce, snapshot.publicKey, snapshot.identity,
    );
    expect(device.activate).not.toHaveBeenCalled();
    expect(device.free).toHaveBeenCalledTimes(1);
});

test('does not silently replace missing MLS state', () => {
    const device = {public_key: () => publicKey, activate: jest.fn(), free: jest.fn()};
    wasm.CloudDevice.mockImplementation(() => device);

    expect(() => restoreCloudDevice(new Uint8Array([9]), credentials))
        .toThrow('Saved MLS state is missing; cloud recovery is required');

    expect(device.activate).not.toHaveBeenCalled();
    expect(wasm.load_storage).not.toHaveBeenCalled();
    expect(device.free).toHaveBeenCalledTimes(1);
});

test('does not replace MLS state when the password derives a different key', () => {
    const device = {public_key: () => new Uint8Array([8]), activate: jest.fn(), free: jest.fn()};
    wasm.CloudDevice.mockImplementation(() => device);

    expect(() => restoreCloudDevice(new Uint8Array([9]), credentials, snapshot)).toThrow(
        'Cloud device credentials do not match this password',
    );
    expect(wasm.load_storage).not.toHaveBeenCalled();
    expect(device.activate).not.toHaveBeenCalled();
    expect(device.free).toHaveBeenCalledTimes(1);
});

test('rejects a snapshot belonging to a different device', () => {
    const device = {public_key: () => publicKey, activate: jest.fn(), free: jest.fn()};
    wasm.CloudDevice.mockImplementation(() => device);

    expect(() => restoreCloudDevice(new Uint8Array([9]), credentials, {
        ...snapshot, publicKey: new Uint8Array([8]),
    })).toThrow('Saved MLS state belongs to a different device');
    expect(wasm.load_storage).not.toHaveBeenCalled();
    expect(device.free).toHaveBeenCalledTimes(1);
});
