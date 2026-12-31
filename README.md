# GranolaTabs browser extension

GranolaTabs is a Chromium and Firefox extension for organizing browser tabs as versioned repositories. It provides local tab-history workflows and connects to the GranolaTabs API for account and cloud features.

Cloud signup uses the local unlock password. Verify the email address, then choose
**Finish signup after email verification** in Settings. To use another device, log in
and approve its code from an existing device; if no device is available, use verified-email
recovery. Existing accounts without a usable device and password verifier require manual recovery.
The backend must be configured for cloud authentication before these features are available.
To enable cloud login for an existing account, unlock the extension on an authorized device
with its existing identity available, then use **Enable login for an existing account** in
Settings. The account email must be verified. If the device identity is unavailable, manual
recovery is required.

## Requirements

- Node.js 18 or newer
- Rust with the `wasm32-unknown-unknown` target
- [`wasm-pack`](https://rustwasm.github.io/wasm-pack/installer/)

## Development setup

```sh
git clone https://github.com/DeonteVanterpool/granolatabs-chrome-extension.git
cd granolatabs-chrome-extension
npm ci
```

Build for the target browser:

```sh
npm run build:chrome
# or
npm run build:firefox
```

The unpacked extension is written to `dist/chrome` or `dist/firefox`. Load the output directory from `chrome://extensions` (with Developer mode enabled) or `about:debugging` in Firefox.

`npm test` runs the Jest tests. `npm run storybook` starts the component storybook locally.

## Project layout

- `src/entries/` contains the options page, background worker, content script, and React frontend entry points.
- `src/libs/` contains application logic, API clients, storage, and browser integration.
- `src/models/` contains the domain models.
- `src/wasm/crypto/` contains the Rust/WebAssembly cryptography crate.
- `src/tests/` contains extension tests.
- `documentation/` contains design notes and implementation documentation.

The IndexedDB rename from NolaTabs to GranolaTabs is migrated on first use; the previous local databases are retained as a recovery copy.

## Related project

The API service lives in the [GranolaTabs backend](https://github.com/DeonteVanterpool/granolatabs-backend).

## Contributing

Install dependencies with `npm ci`, and run `npm test` before submitting changes. API requests use `https://api.granolatabs.com`.

## Credits

The initial React/Webpack extension setup was based on [Chrome Extension Boilerplate React](https://github.com/lxieyang/chrome-extension-boilerplate-react).

## License

MIT. See [`LICENSE`](LICENSE).
