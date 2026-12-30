import * as crypto from '../libs/handlers/cryptography';
import { ApiClient } from '../libs/api/client';

jest.mock('true-myth/result', () => ({
  err: (error: string) => ({ isErr: true, error }),
  ok: (value: unknown) => ({ isOk: true, value }),
}));

jest.mock('../libs/handlers/cryptography', () => ({
  generateSalt: jest.fn(() => new Uint8Array(16)),
  public_key: jest.fn(() => new Uint8Array([0xab])),
  sign_message: jest.fn(() => new Uint8Array([0xcd])),
  uuid: jest.fn(() => '00000000-0000-4000-8000-000000000001'),
}));

const mockFetch = jest.fn();

beforeEach(() => {
  mockFetch.mockReset();
  jest.clearAllMocks();
  global.fetch = mockFetch as typeof fetch;
});

test('signup signs the exact JSON body with the endpoint path as context', async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    text: async () => 'Signup successful',
  });
  const client = new ApiClient('http://localhost:3892');

  const result = await client.signup('Example', 'user@example.com');

  expect(result.isOk).toBe(true);
  const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('http://localhost:3892/auth/signup');
  const payload = JSON.parse(options.body as string);
  expect(payload).toMatchObject({
    username: 'Example',
    email: 'user@example.com',
    public_key: 'ab',
    account_salt: Array(16).fill(0),
  });
  expect(payload.signature).toBeUndefined();
  expect(new Headers(options.headers).get('x-signature')).toBe('cd');
  expect(crypto.sign_message).toHaveBeenCalledWith(
    new TextEncoder().encode(JSON.stringify(payload)),
    new TextEncoder().encode('/auth/signup')
  );
});

test('authenticated requests sign the timestamp and body and use JSON authorization', async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    text: async () => '00000000-0000-4000-8000-000000000001',
  });
  const client = new ApiClient('http://localhost:3892');

  const result = await client.me();

  expect(result.isOk).toBe(true);
  const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
  const headers = new Headers(options.headers);
  const authorization = JSON.parse(headers.get('Authorization') as string);
  expect(authorization.public_key).toBe('ab');
  expect(Number.isInteger(authorization.timestamp)).toBe(true);
  expect(headers.get('x-signature')).toBe('cd');

  const signedMessage = (crypto.sign_message as jest.Mock).mock
    .calls[0][0] as Uint8Array;
  expect(signedMessage.length).toBe(8);
  expect(new DataView(signedMessage.buffer).getBigInt64(0, false)).toBe(
    BigInt(authorization.timestamp)
  );
  expect((crypto.sign_message as jest.Mock).mock.calls[0][1]).toEqual(
    new TextEncoder().encode('/auth/me')
  );
});

test("checkout reads the redirect URL from the API's JSON response", async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    status: 201,
    json: async () => ({ url: 'https://checkout.example/session' }),
  });
  const client = new ApiClient('http://localhost:3892');

  const result = await client.startCheckout(2, 1);

  expect(result).toEqual({
    isOk: true,
    value: 'https://checkout.example/session',
  });
  const [, options] = mockFetch.mock.calls[0] as [string, RequestInit];
  expect(JSON.parse(options.body as string)).toEqual({
    months: 1,
    subscription_type: 'synccollaborate',
  });
});

test('reads the raw account salt returned by the backend', async () => {
  const salt = Uint8Array.from({ length: 16 }, (_, index) => index + 128);
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    arrayBuffer: async () => salt.buffer,
  });
  const result = await new ApiClient('http://localhost:3892').getSalt('user');
  expect(result).toEqual({ isOk: true, value: salt });
});

test('confirms a device using its public key as the signed text body', async () => {
  mockFetch.mockResolvedValue({ ok: true, status: 200 });
  const result = await new ApiClient('http://localhost:3892').confirmAddDevice(
    'abcd'
  );
  expect(result.isOk).toBe(true);
  const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
  expect(url).toBe('http://localhost:3892/devices/add');
  expect(options.body).toBe('abcd');
  expect(new Headers(options.headers).get('Content-Type')).toBe('text/plain');
  const [message, context] = (crypto.sign_message as jest.Mock).mock.calls[0];
  expect(message.slice(8)).toEqual(new TextEncoder().encode('abcd'));
  expect(context).toEqual(new TextEncoder().encode('/devices/add'));
});
