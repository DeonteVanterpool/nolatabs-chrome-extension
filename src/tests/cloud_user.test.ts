import {createLocalUser} from '../libs/handlers/user';

jest.mock('../libs/db/storage', () => ({
    createUser: jest.fn(),
}));
jest.mock('../libs/handlers/cryptography', () => ({
    generateSalt: jest.fn((length = 16) => new Uint8Array(length)),
    encrypt_kek: jest.fn(async () => new Uint8Array([9])),
    base64ToUint8Array: jest.fn(() => new Uint8Array(16)),
    captureMlsSnapshot: jest.fn(),
}));
jest.mock('true-myth/result', () => ({
    ok: (value: unknown) => ({isOk: true, isErr: false, value}),
}));

const db = jest.requireMock('../libs/db/storage');
const crypto = jest.requireMock('../libs/handlers/cryptography');
const credentials = {
    accountId: 'account',
    deviceId: 'device',
    email: 'person@example.test',
    accountSalt: new Uint8Array(16),
    deviceSalt: new Uint8Array(16),
    publicKey: new Uint8Array([1]),
};

beforeEach(() => {
    jest.clearAllMocks();
});

test('persists cloud credentials and encrypted MLS state with the local user', async () => {
    const snapshot = {ciphertext: new Uint8Array([2])};
    crypto.captureMlsSnapshot.mockReturnValue(snapshot);
    db.createUser.mockResolvedValue({isErr: false});

    await createLocalUser(false, 'hash', 'salt', credentials);

    expect(db.createUser).toHaveBeenCalledWith(
        expect.objectContaining({
            id: 'account',
            email: 'person@example.test',
            encryptedMasterKey: new Uint8Array([9]),
        }),
        credentials,
        snapshot,
    );
});

test('does not create a cloud user if device state is missing', async () => {
    crypto.captureMlsSnapshot.mockReturnValue(undefined);

    await expect(createLocalUser(false, 'hash', 'salt', credentials))
        .rejects.toThrow('Cloud device is not initialized');
    expect(db.createUser).not.toHaveBeenCalled();
});

test('surfaces local storage failure', async () => {
    db.createUser.mockResolvedValue({isErr: true, error: 'user already exists'});

    await expect(createLocalUser(false, 'hash', 'salt'))
        .rejects.toThrow('user already exists');
});
