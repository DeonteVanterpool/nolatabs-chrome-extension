# GranolaTabs browser extension

GranolaTabs is a Chromium and Firefox extension for organizing browser tabs as versioned repositories. It provides local tab-history workflows and connects to the GranolaTabs API for account and cloud features.

## Requirements

- Node.js 18 or newer
- Rust with the `wasm32-unknown-unknown` target
- [`wasm-pack`](https://rustwasm.github.io/wasm-pack/installer/)
- Firebase web-app configuration for the GranolaTabs Firebase project

## Development setup

```sh
git clone https://github.com/DeonteVanterpool/granolatabs-chrome-extension.git
cd granolatabs-chrome-extension
npm ci
```

Provide the six Firebase web-app values from the Firebase console before building. These are public client configuration values, not Firebase Admin credentials:

```sh
export FIREBASE_API_KEY="..."
export FIREBASE_AUTH_DOMAIN="granolatabs.firebaseapp.com"
export FIREBASE_PROJECT_ID="granolatabs"
export FIREBASE_STORAGE_BUCKET="..."
export FIREBASE_MESSAGING_SENDER_ID="..."
export FIREBASE_APP_ID="..."
```

Then build for the target browser:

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

Install dependencies with `npm ci`, configure Firebase for builds that include cloud authentication, and run `npm test` before submitting changes. API requests use `https://api.granolatabs.com`.

## Credits

The initial React/Webpack extension setup was based on [Chrome Extension Boilerplate React](https://github.com/lxieyang/chrome-extension-boilerplate-react).

## License

MIT. See [`LICENSE`](LICENSE).
