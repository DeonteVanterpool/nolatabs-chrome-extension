import { Result } from 'true-myth';
import { err, ok } from 'true-myth/result';
import * as crypto from '../handlers/cryptography';

const encoder = new TextEncoder();
const defaultBaseUrl = 'https://api.granolatabs.com';

export type AccountSettings = {
  preferred_command_style: 'terminal style' | 'plain-english style';
  auto_commit_behaviour: 'timer' | 'count' | 'off';
  auto_commit_timer_interval: number;
  auto_commit_count_interval: number;
  auto_pull_behaviour: 'timer' | 'on' | 'off';
  auto_push_behaviour: 'timer' | 'count' | 'off';
  auto_push_timer_interval: number;
  auto_push_count_interval: number;
  auto_pull_timer_interval: number;
};

export type UpdateAccountSettings = Omit<
  AccountSettings,
  'preferred_command_style'
> & {
  preferred_command_style: 'unix' | 'plain-english';
};

export type AddDevicePayload = {
  uuid: string;
  device_id: string;
  public_key: string;
  timestamp: number;
  message: number[];
};

export type PendingDevice = {
  device_info: AddDevicePayload;
  sig: string;
};

export type BackupInfo = {
  device_id: string | null;
  parts: number;
  timestamp: string;
};

export type BackupPayload = {
  data: number[];
  timestamp_secs: number;
  timestamp_nsecs: number;
  part: number;
};

type RequestOptions = {
  method?: string;
  body?: string;
  signing?: 'body' | 'authenticated';
};

type ResponseParser<T> = (response: Response) => Promise<T>;

async function parseJson<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
}

function signatureMessage(
  timestamp: number,
  body: Uint8Array
): Uint8Array<ArrayBuffer> {
  const message = new Uint8Array(8 + body.length);
  new DataView(message.buffer).setBigInt64(0, BigInt(timestamp), false);
  message.set(body, 8);
  return message;
}

export class ApiClient {
  private readonly baseUrl: URL;

  constructor(baseUrl = defaultBaseUrl) {
    this.baseUrl = new URL(baseUrl);
  }

  private async request<T>(
    path: string,
    options: RequestOptions,
    parseResponse: ResponseParser<T>
  ): Promise<Result<T, string>> {
    const url = new URL(path, this.baseUrl);
    const bodyBytes =
      options.body === undefined
        ? new Uint8Array()
        : encoder.encode(options.body);
    const headers = new Headers();

    if (options.body !== undefined) {
      headers.set('Content-Type', 'application/json');
    }

    if (options.signing) {
      try {
        const publicKey = toHex(crypto.public_key());
        const context = encoder.encode(url.pathname);
        let message = bodyBytes;

        if (options.signing === 'authenticated') {
          const timestamp = Math.floor(Date.now() / 1000);
          message = signatureMessage(timestamp, bodyBytes);
          headers.set(
            'Authorization',
            JSON.stringify({ public_key: publicKey, timestamp })
          );
        }

        headers.set(
          'x-signature',
          toHex(crypto.sign_message(message, context))
        );
      } catch (error) {
        return err(
          `Signing error: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }

    let response: Response;
    try {
      response = await fetch(url.toString(), {
        method: options.method ?? 'GET',
        headers,
        ...(options.body === undefined ? {} : { body: options.body }),
      });
    } catch (error) {
      return err(
        `Network error: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    if (!response.ok) {
      try {
        const details = await response.text();
        return err(
          `HTTP error! status: ${response.status}${
            details ? `: ${details}` : ''
          }`
        );
      } catch {
        return err(
          `HTTP error! status: ${response.status}; unable to read response body`
        );
      }
    }

    try {
      return ok(await parseResponse(response));
    } catch (error) {
      return err(
        `Invalid API response: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  ping(): Promise<Result<string, string>> {
    return this.request('/ping', {}, (response) => response.text());
  }

  async signup(
    username: string,
    email: string
  ): Promise<Result<string, string>> {
    let payload: {
      username: string;
      email: string;
      account_salt: number[];
      uuid: string;
      device_id: string;
      public_key: string;
      timestamp: number;
    };
    try {
      payload = {
        username: username || '',
        email: email || '',
        account_salt: Array.from(crypto.generateSalt(16)),
        uuid: crypto.uuid(),
        device_id: crypto.uuid(),
        public_key: toHex(crypto.public_key()),
        timestamp: Math.floor(Date.now() / 1000),
      };
    } catch (error) {
      return err(
        `Signing error: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }

    return this.request(
      '/auth/signup',
      { method: 'POST', body: JSON.stringify(payload), signing: 'body' },
      async (response) => (await response.text()) || 'Signup successful'
    );
  }

  verifyEmail(userId: string, nonce: string): Promise<Result<string, string>> {
    return this.request(
      `/auth/verify-email/${encodeURIComponent(userId)}/${encodeURIComponent(
        nonce
      )}`,
      {},
      (response) => response.text()
    );
  }

  getSalt(userId: string): Promise<Result<Uint8Array, string>> {
    return this.request(
      `/auth/salt/${encodeURIComponent(userId)}`,
      {},
      async (response) => {
        const value: unknown = await response.json();
        if (
          !Array.isArray(value) ||
          value.length !== 16 ||
          value.some(
            (byte) => !Number.isInteger(byte) || byte < 0 || byte > 255
          )
        ) {
          throw new Error('account salt must contain 16 bytes');
        }
        return Uint8Array.from(value);
      }
    );
  }

  me(): Promise<Result<string, string>> {
    return this.request('/auth/me', { signing: 'authenticated' }, (response) =>
      response.text()
    );
  }

  listDevices(): Promise<Result<string[], string>> {
    return this.request(
      '/devices',
      { signing: 'authenticated' },
      parseJson<string[]>
    );
  }

  initiateAddDevice(payload: AddDevicePayload): Promise<Result<void, string>> {
    return this.request(
      '/devices/initiate_add',
      { method: 'POST', body: JSON.stringify(payload), signing: 'body' },
      async () => undefined
    );
  }

  pendingDevice(): Promise<Result<PendingDevice, string>> {
    return this.request(
      '/devices/adding',
      { signing: 'authenticated' },
      parseJson<PendingDevice>
    );
  }

  confirmAddDevice(publicKey: string): Promise<Result<void, string>> {
    const url = new URL('/devices/add', this.baseUrl);
    url.searchParams.set('public_key', publicKey);
    return this.request(
      `${url.pathname}${url.search}`,
      { method: 'POST', signing: 'authenticated' },
      async () => undefined
    );
  }

  revokeDevice(deviceId: string): Promise<Result<void, string>> {
    return this.request(
      `/auth/devices/${encodeURIComponent(deviceId)}`,
      { method: 'DELETE', signing: 'authenticated' },
      async () => undefined
    );
  }

  getSettings(): Promise<Result<AccountSettings, string>> {
    return this.request(
      '/account/settings',
      { signing: 'authenticated' },
      parseJson<AccountSettings>
    );
  }

  updateSettings(
    settings: UpdateAccountSettings
  ): Promise<Result<void, string>> {
    return this.request(
      '/account/settings',
      {
        method: 'POST',
        body: JSON.stringify(settings),
        signing: 'authenticated',
      },
      async () => undefined
    );
  }

  listBackups(): Promise<Result<BackupInfo[], string>> {
    return this.request(
      '/backup/list',
      { signing: 'authenticated' },
      parseJson<BackupInfo[]>
    );
  }

  getBackup(
    timestampSecs: number,
    timestampNsecs: number,
    part: number
  ): Promise<Result<Uint8Array, string>> {
    const query = new URLSearchParams({
      timestamp_secs: String(timestampSecs),
      timestamp_nsecs: String(timestampNsecs),
      part: String(part),
    });
    return this.request(
      `/backup/get?${query}`,
      { signing: 'authenticated' },
      async (response) => new Uint8Array(await response.arrayBuffer())
    );
  }

  uploadBackup(payload: BackupPayload): Promise<Result<void, string>> {
    return this.request(
      '/backup/upload',
      {
        method: 'POST',
        body: JSON.stringify(payload),
        signing: 'authenticated',
      },
      async () => undefined
    );
  }

  async startCheckout(
    type: 1 | 2,
    months: number
  ): Promise<Result<string, string>> {
    if (!Number.isInteger(months) || months < 1) {
      return err('months must be a positive integer');
    }
    return this.request(
      '/payment/checkout',
      {
        method: 'POST',
        body: JSON.stringify({
          months,
          subscription_type: type === 1 ? 'cloudsync' : 'synccollaborate',
        }),
        signing: 'authenticated',
      },
      async (response) => {
        const body: unknown = await response.json();
        if (
          typeof body !== 'object' ||
          body === null ||
          !('url' in body) ||
          typeof body.url !== 'string'
        ) {
          throw new Error('checkout session has no URL');
        }
        return body.url;
      }
    );
  }
}

const defaultClient = new ApiClient();

export function signup(
  username: string,
  email: string
): Promise<Result<string, string>> {
  return defaultClient.signup(username, email);
}

export function start_checkout(
  type: 1 | 2,
  months: number
): Promise<Result<string, string>> {
  return defaultClient.startCheckout(type, months);
}
