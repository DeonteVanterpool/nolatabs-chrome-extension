# Data sent to the server

_Last updated: 2027-01-01_

The extension talks only to the GranolaTabs API at `https://api.granolatabs.com`
(configured in `src/libs/api/client.ts`, used by `src/libs/api/cloud.ts`, and the
only host in `src/manifest.json`'s `host_permissions`).

Two different kinds of encryption apply:

- **Encryption in transit:** every request uses HTTPS/TLS. This protects all
  traffic against network observers, but the server (and anything that can
  terminate TLS) can read anything that is not encrypted at the application
  layer.
- **Client-side (application-layer) encryption:** only backup contents are
  encrypted before being uploaded. Account data, authentication metadata,
  settings, and backup metadata are sent as plaintext JSON, hex strings, or URL
  parameters over TLS.

No analytics, telemetry, or other third-party network requests were found in
the extension code.

## Summary

| Feature | Data sent to the server | Client-side encrypted? |
| --- | --- | --- |
| Cloud signup | Username, email, account UUID, device UUID, account salt, device public key, timestamp, OPAQUE registration messages | No (the password itself is protected by OPAQUE and is never sent) |
| Enable cloud login for an existing account | OPAQUE registration messages, device public key/timestamp/signature | No |
| Cloud login and device approval | Email, OPAQUE login messages, proof token, device/request IDs, enrollment/approval transcripts with device signatures and pairing-key MACs | No (the password, pairing key, and 6-digit confirmation code are never sent) |
| Account preferences and backup schedule | Settings JSON | No |
| Subscription checkout | `months`, `subscription_type` | No |
| Encrypted backups (v2) | AES-256-GCM ciphertext of local database, window state, and extension storage (including the 6-digit backup code); plus backup ID, parent ID, part count, part index | **Yes**, for backup contents; metadata is not encrypted |
| Backup code | Generated on startup, stored locally, shown in Settings > Backups, and sent only inside encrypted backups | **Yes**, when uploaded in a backup; stored in plaintext locally for display |
| Legacy backups | Read-only in current flows: legacy backup metadata and parts (stored blobs are encrypted); `/backup/upload` exists but is not called | Stored contents were encrypted; metadata is not |
| Authenticated requests (all of the above that are signed) | Device public key, Unix timestamp, request path, request body, ML-DSA-87 signature | No |
| Local-only features (tabs, repositories, commits, unlock, device settings) | Nothing, unless included in a backup | N/A |

## Authentication and signing metadata

Most API requests are signed with an ML-DSA-87 key. Nothing here is encrypted
beyond TLS; it identifies the account/device and proves the request came from
it.

- The `Authorization` header is a JSON string containing the device's
  `public_key` (hex) and a Unix `timestamp` (seconds).
- The `x-signature` header is the hex-encoded ML-DSA-87 signature over
  `timestamp (8 bytes, big-endian) || request body`, with the URL pathname as
  the signature context.
- `cloud.signup` signs only the JSON request body (the body itself contains the
  public key and timestamp) and sends `x-signature`.
- `GET` requests have an empty body; their signature covers the timestamp and
  path context.
- The server therefore sees the public key, timestamp, path, query parameters,
  body, request timing, and network metadata (such as IP address) for every
  request.

The local password, derived master key, backup encryption key, and private
device signing key are never sent. The device signing key and backup key are
derived locally from the password and salts (`src/wasm/crypto/src/mls.rs`,
`src/wasm/crypto/src/backup.rs`).

## Cloud account and authentication endpoints

These are implemented in `src/libs/api/cloud.ts` and
`src/wasm/crypto/src/password_auth.rs`.

### Signup (`/auth/cloud/registration/start`, `/auth/signup`)

1. `POST /auth/cloud/registration/start` sends
   `{ registration_request: <hex OPAQUE registration request> }`. Unsigned.
2. `POST /auth/signup` sends:

   ```json
   {
     "username": "...",
     "email": "...",
     "account_salt": [16 bytes],
     "uuid": "<account UUID>",
     "device_id": "<device UUID>",
     "public_key": "<hex ML-DSA-87 device public key>",
     "timestamp": 1234567890,
     "registration_id": "...",
     "registration_upload": "<hex OPAQUE registration upload>"
   }
   ```

   Signed with the candidate device key (`x-signature` over the body). The
   `deviceSalt` stays local and is not included in the request.

   The username, email, account salt, account/device IDs, public key, and
   timestamp are **not** application-layer encrypted. The OPAQUE messages do
   not contain the plaintext password.

### Enable login for an existing account (`/auth/cloud/verifier/start`, `/auth/cloud/verifier/finish`)

- Sends OPAQUE registration messages (`registration_request`, then
  `{ registration_id, registration_upload }`), signed with the existing active
  device (`Authorization` plus `x-signature`).
- No username or email is included.

### Login and device approval (`/auth/cloud/login/*`, `/auth/cloud/session`, `/auth/cloud/request-status`)

- `POST /auth/cloud/login/start` sends
  `{ email, credential_request: <hex OPAQUE login request> }`. Unsigned. The
  email is plaintext over TLS.
- `POST /auth/cloud/login/finish` sends
  `{ login_id, credential_finalization: <hex OPAQUE finalization> }`. Unsigned.
  The server returns `proof_token`, `user_id`, and `account_salt`.
- The client derives the device key and the device-pairing key
  (`granolatabs-pairing-v1` Argon2id over the password and account salt) and
  builds an enrollment proof for this device:
  `{ enrollment: {version, account_id, device_id, public_key, nonce, issued_at,
  expires_at}, signature, mac }`. `signature` is the new device's ML-DSA-87
  signature and `mac` is an HMAC-SHA-256 with the pairing key over the
  canonical transcript (see below). The pairing key never leaves WASM.
- `POST /auth/cloud/session` sends `{ proof_token, device_id, enrollment_proof }`,
  signed with the device key derived from the password and salts. If the device
  is registered it returns `{status: "authenticated", user_id, device_id}` —
  accepted only for the device that locally created the pending signup. A fresh
  login always requires approval. Otherwise it returns
  `{status: "approval_required", request_id, expires_in, approval_methods}` with
  the only method being `existing_device` (empty when the account has no active
  device).
- `POST /auth/cloud/request-status` sends `{ request_id }`, signed with the same
  candidate device key. When approved it returns `user_id`, `device_id`, and the
  origin device's `approval_proof`
  (`{ approval: {version, account_id, request_id, enrollment_hash,
  origin_device_id, origin_public_key, nonce, issued_at, expires_at}, signature,
  mac }`). The new device verifies the signature, the pairing MAC, the request
  binding, and the timestamps before accepting the device as authorized. A bare
  `"approved"` response from the server is never trusted.

Canonical transcript encoding (shared with the backend): each field is a
big-endian `u32` byte length followed by the field bytes, in the order listed,
with the domain tag (`granolatabs-enrollment-v1` or
`granolatabs-origin-approval-v1`) first and timestamps as 64-bit big-endian
seconds. Signatures use the ML-DSA-87 context
`granolatabs-device-authorization-v1`.

The six-digit confirmation code is derived locally from the pairing key and the
enrollment transcript; the new device shows it and the existing device verifies
what the user enters. It is never sent to the server.

All of these payloads are **not** application-layer encrypted.

### Approving another device while logged in (`/auth/cloud/device-requests*`)

- `GET /auth/cloud/device-requests` sends no body; it is signed with the active
  device (`Authorization` header). The response lists pending requests
  including request ID, device ID, public key, timestamps, and the new device's
  `enrollment_proof`. Before a request is shown or approved, the extension
  re-verifies the enrollment signature and pairing MAC; requests the server
  invented or altered are dropped and never approved.
- `POST /auth/cloud/device-requests/:requestId/approve` sends
  `{ approval_proof }` with the request ID in the URL path, signed with the
  active device. The approval proof is signed by the active device key and
  MACed with the pairing key over the approval transcript; the server can only
  relay it.

Email recovery has been removed: `/auth/cloud/recovery/start` and
`/auth/cloud/recovery/confirm` return 410. The server cannot authorize a device
on its own.

### Other auth/account endpoints defined in the API client

These are implemented in `src/libs/api/client.ts` but are not currently called
by the extension UI/background flows (some are only exercised by tests):

- `GET /ping` — no data.
- `GET /auth/salt/:userId` — user ID in the URL path; unsigned.
- `GET /auth/verify-email/:userId/:nonce` — user ID and verification nonce in
  the URL path; unsigned.
- `GET /auth/me` — signed, no body.
- `GET /devices` — signed, no body.
- `DELETE /auth/devices/:deviceId` — device ID in the URL path, signed.

## Account settings and subscription

### Settings (`/account/settings`)

`GET /account/settings` retrieves the account settings. `POST /account/settings`
sends the full merged settings object as plaintext JSON (signed):

```json
{
  "preferred_command_style": "unix",
  "auto_commit_behaviour": "timer | count | off",
  "auto_commit_timer_interval": 0,
  "auto_commit_count_interval": 0,
  "auto_pull_behaviour": "timer | on | off",
  "auto_pull_timer_interval": 0,
  "auto_push_behaviour": "timer | count | off",
  "auto_push_timer_interval": 0,
  "auto_push_count_interval": 0
}
```

These values are **not** application-layer encrypted.

While the extension is unlocked with a cloud account, the background scheduled
backup task polls `GET /account/settings` (cached locally for 5 minutes) even
when automatic backup is off. This sends only the signed authentication
metadata.

### Checkout (`/payment/checkout`)

`POST /payment/checkout` sends `{ months, subscription_type }`, where
`subscription_type` is `"cloudsync"` or `"synccollaborate"`. Not
application-layer encrypted. The response is a checkout URL that the extension
opens in a browser tab; payment details are handled by the external checkout
site, not sent by the extension.

## Backups

Implemented in `src/libs/handlers/backup.ts`,
`src/libs/handlers/backup_restore.ts`, and encrypted in
`src/wasm/crypto/src/backup.rs`.

Backups are uploaded in chunks of up to 200,000 bytes (up to 256 parts, roughly
51 MB maximum) as JSON number arrays. A first backup is full; later v2 backups
are incremental, sending changed sections plus `storage:userInfo` every time.

### Backup v2 endpoints

| Endpoint | Data sent | Encrypted? |
| --- | --- | --- |
| `POST /backup/v2/start` | `{ id: <backup UUID>, parent_id: <UUID or null>, part_count }` | **No** (metadata only) |
| `POST /backup/v2/part` | `{ id, part, data: [<ciphertext bytes>] }` | **Yes** for `data`; `id` and part index are metadata |
| `POST /backup/v2/finish` | `{ id }` | No (metadata only) |
| `GET /backup/v2/list` | No body; signed request | N/A (server returns backup metadata) |
| `POST /backup/v2/get` | `{ id, part }` | N/A (server returns encrypted part) |

All of these requests are signed with the active device key (`Authorization`
with public key/timestamp and `x-signature`). The server also knows which
account/device is making the request, backup IDs and parent relationships, part
counts, part sizes, and upload/download times.

### What is inside the encrypted backup

The encrypted plaintext is a JSON v2 envelope
`{ version: 2, id, parentId, createdAt, changes, removed }`. The `changes`
object contains sections from:

- **`storage:<table>`** — every table in the `GranolaTabsStorage` IndexedDB
  database:
  - `userInfo`: username, email, account ID, premium flag, password
    verification key, password salt, encrypted master key and nonce, cloud
    credentials (email, account/device IDs, account/device salts, public key),
    pending signup data, and MLS snapshot (encrypted MLS state, nonce, public
    key, identity).
  - `userSettings`: developer mode, auto-commit/auto-push flags, commit mode,
    commit interval.
  - `repos`: repository IDs, names, owner IDs.
  - `branches`: branch IDs, names, repository IDs, tip hashes.
  - `commits`: hashes, repository IDs, authors, timestamps, commit messages,
    branch names.
  - `commitsParents`, `additions`, `deletions`: commit graph and tab-diff
    metadata.
  - `tabs`: browser tab IDs, URLs, titles, favicons, and pinned state.
  - Any other/migration tables present in the database.
- **`windowState`** — `GranolaTabsState` rows: window ID, session ID,
  repository ID, branch ID.
- **`extensionStorage`** — all `chrome.storage.local` entries except the
  extension's own `backupState`, `backupSyncState`, and `autoCommitState`
  bookkeeping keys. This includes `backupCode`, a locally generated six-digit
  code shown in Settings > Backups for out-of-band sharing.

All of this is encrypted before upload. The server stores the ciphertext and
cannot decrypt it without the password-derived backup key.

### Backup code

- On startup the client generates a six-digit code (000000–999999) using
  `crypto.getRandomValues` and stores it in `chrome.storage.local` under
  `backupCode`. The same code is reused across restarts and backups.
- The code is shown in Settings > Backups so it can be shared out of band.
- The code is rotated when a device is added to the cloud account (on
  successful cloud signup completion, cloud enrollment, cloud device approval,
  or cloud device login).
- The plaintext code is never sent by itself. It travels only inside the
  encrypted backup envelope as part of `extensionStorage`, so the server sees
  only ciphertext.

### Backup encryption details

- Key derivation: Argon2 (default parameters) over the password with salt
  `granolatabs-backup-v1 || accountSalt` (16-byte account salt) producing a
  32-byte key.
- Cipher: AES-256-GCM with a random 12-byte nonce.
- Stored blob format: `GTBK\x01` magic, 12-byte nonce, then ciphertext.
- The key lives in WASM memory while unlocked and is cleared on logout.
- The encrypted v2 envelope is split into parts *after* encryption; the server
  sees ciphertext only.

### Legacy backups

- `GET /backup/list` lists legacy backup metadata (`device_id`, `parts`,
  `timestamp`); signed request.
- `GET /backup/get?timestamp_secs=...&timestamp_nsecs=...&part=...&device_id=...`
  downloads legacy encrypted parts; signed request with device/timestamp
  metadata in the query string.
- Legacy parts are decrypted with the same client-side backup decryption
  (`crypto.decryptBackup`) and contain a v1 envelope (`version: 1`, `storage`,
  `state`, `extensionStorage`).
- `POST /backup/upload` is defined in the API client
  (`{ data: [bytes], timestamp_secs, timestamp_nsecs, part }`) but is not called
  by current extension code.

## Data that is never sent to the server

- The local password, derived master key, backup key, device-pairing key, and
  private device signing key. The pairing key authenticates device
  authorizations end to end; only its signatures and MACs are sent.
- The six-digit device confirmation code and the plaintext backup code (only
  its encrypted backup copy is sent).
- Plaintext tab URLs/titles, repository history, commit messages, or other
  local database contents, except as ciphertext inside a backup.
- Local device settings are not sent to the account settings endpoint; they are
  only uploaded inside encrypted backups as part of the local database.
- No data from purely local features is transmitted unless a backup is
  uploaded.

The server also cannot authorize a device: enrollment requests and approvals
carry device signatures and pairing-key MACs that the devices verify
themselves. The server can relay or discard them, but cannot forge them.
Offline password guessing from a captured proof remains possible, exactly as
with an encrypted backup.

## Relevant code

- `src/libs/api/client.ts` — REST endpoints, request signing, base URL.
- `src/libs/api/cloud.ts` — OPAQUE signup/login, device approval.
- `src/libs/handlers/device_authorization.ts` — canonical enrollment/approval
  transcripts, proof creation and verification, confirmation codes.
- `src/libs/handlers/backup.ts` — backup collection, chunking, upload, sync.
- `src/libs/handlers/backup_code.ts` — six-digit backup code generation,
  persistence, and rotation.
- `src/libs/handlers/backup_restore.ts` — backup download/decryption.
- `src/wasm/crypto/src/backup.rs` — backup key derivation and AES-256-GCM.
- `src/wasm/crypto/src/pairing.rs` — pairing key derivation, HMAC, and
  confirmation codes.
- `src/wasm/crypto/src/password_auth.rs` — OPAQUE registration/login.
- `src/wasm/crypto/src/mls.rs` — device key derivation, ML-DSA-87 signing and
  verification.
- `src/libs/db/storage.ts`, `src/libs/db/state.ts` — databases included in
  backups.
- `src/entries/background/index.ts` — cloud flows and scheduled backups.
