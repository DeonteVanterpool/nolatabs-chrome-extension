# Code layout

The extension uses Webpack to build separate browser entry points from `src/entries/`.

## `src/entries`

- `background/` implements the extension background worker.
- `content/` implements the script injected into web pages.
- `frontend/` contains the React-based GranolaTabs interface.
- `options/` contains the extension options page.

## `src/libs`

Shared application code, including browser integration, API clients, cryptography handlers, local persistence, and domain logic.

## Other source directories

- `src/models/`: domain types and models.
- `src/tests/`: Jest tests.
- `src/wasm/crypto/`: Rust crate compiled to WebAssembly for browser cryptography.
- `src/assets/`: images and other static assets.

## Backend

The Rust/Axum API and its local development instructions are in the [GranolaTabs backend repository](https://github.com/DeonteVanterpool/granolatabs-backend).
