import { Result } from 'true-myth';
import { err, ok } from 'true-myth/result';
import * as crypto from '../handlers/cryptography';

const encoder = new TextEncoder();
export const defaultBaseUrl = 'https://api.granolatabs.com';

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

export type IncrementalBackup = {
  id: string;
  device_id: string;
  parent_id: string | null;
  created: string;
  part_count: number;
};

/** The subscription view reported by `/auth/me` and the payment endpoints. */
export type SubscriptionStatus = {
  premium: boolean;
  plan: 'cloud sync' | 'sync collaborate' | null;
  paused: boolean;
  paused_remaining_seconds: number;
  paid_until: string | null;
};

export type AccountInfo = {
  id: string;
  username: string | null;
  verified: boolean;
  subscription: SubscriptionStatus;
};

export type DeviceInfo = {
  device_id: string;
  public_key: string;
  name: string;
};

type RequestOptions = {
  method?: string;
  body?: string;
  signing?: 'authenticated';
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
        const value = new Uint8Array(await response.arrayBuffer());
        if (value.length !== 16) {
          throw new Error('account salt must contain 16 bytes');
        }
        return value;
      }
    );
  }

  me(): Promise<Result<AccountInfo, string>> {
    return this.request('/auth/me', { signing: 'authenticated' }, parseJson<AccountInfo>);
  }

  listDevices(): Promise<Result<DeviceInfo[], string>> {
    return this.request(
      '/devices',
      { signing: 'authenticated' },
      parseJson<DeviceInfo[]>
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
    part: number,
    deviceId?: string
  ): Promise<Result<Uint8Array, string>> {
    const query = new URLSearchParams({
      timestamp_secs: String(timestampSecs),
      timestamp_nsecs: String(timestampNsecs),
      part: String(part),
    });
    if (deviceId !== undefined) query.set('device_id', deviceId);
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

  startIncrementalBackup(id: string, parent_id: string | null, part_count: number): Promise<Result<void, string>> {
    return this.request('/backup/v2/start', {
      method: 'POST', signing: 'authenticated', body: JSON.stringify({id, parent_id, part_count}),
    }, async () => undefined);
  }

  uploadIncrementalPart(id: string, part: number, data: Uint8Array): Promise<Result<void, string>> {
    return this.request('/backup/v2/part', {
      method: 'POST', signing: 'authenticated', body: JSON.stringify({id, part, data: Array.from(data)}),
    }, async () => undefined);
  }

  finishIncrementalBackup(id: string): Promise<Result<void, string>> {
    return this.request('/backup/v2/finish', {
      method: 'POST', signing: 'authenticated', body: JSON.stringify({id}),
    }, async () => undefined);
  }

  listIncrementalBackups(): Promise<Result<IncrementalBackup[], string>> {
    return this.request('/backup/v2/list', {signing: 'authenticated'}, parseJson<IncrementalBackup[]>);
  }

  getIncrementalPart(id: string, part: number): Promise<Result<Uint8Array, string>> {
    return this.request('/backup/v2/get', {
      method: 'POST', signing: 'authenticated', body: JSON.stringify({id, part}),
    }, async response => new Uint8Array(await response.arrayBuffer()));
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

export function start_checkout(
  type: 1 | 2,
  months: number
): Promise<Result<string, string>> {
  return defaultClient.startCheckout(type, months);
}
