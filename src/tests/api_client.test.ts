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

test('authenticated requests sign the timestamp and body and use JSON authorization', async () => {
  mockFetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({
      id: '00000000-0000-4000-8000-000000000001',
      username: 'tester',
      verified: true,
      subscription: {
        premium: true,
        plan: 'cloud sync',
        paused: false,
        paused_remaining_seconds: 0,
        paid_until: '2027-02-01T00:00:00Z',
      },
    }),
  });
  const client = new ApiClient('http://localhost:3892');

  const result = await client.me();

  expect(result).toEqual({
    isOk: true,
    value: {
      id: '00000000-0000-4000-8000-000000000001',
      username: 'tester',
      verified: true,
      subscription: {
        premium: true,
        plan: 'cloud sync',
        paused: false,
        paused_remaining_seconds: 0,
        paid_until: '2027-02-01T00:00:00Z',
      },
    },
  });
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

test('requests a backup from a specified device', async () => {
  const bytes = Uint8Array.of(1, 2, 3);
  mockFetch.mockResolvedValue({
    ok: true, status: 200, arrayBuffer: async () => bytes.buffer,
  });
  const result = await new ApiClient('http://localhost:3892').getBackup(123, 0, 1, 'device-id');
  expect(result).toEqual({isOk: true, value: bytes});
  const [url] = mockFetch.mock.calls[0] as [string, RequestInit];
  expect(new URL(url).searchParams.get('device_id')).toBe('device-id');
});
