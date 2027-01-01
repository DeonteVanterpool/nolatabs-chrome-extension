import {defaultBaseUrl} from './client';
import * as crypto from '../handlers/cryptography';

const encoder = new TextEncoder();
const EVENTS_PATH = '/auth/cloud/events';

export type CloudSocketEvent = {kind: string; [key: string]: unknown};

interface CloudEventsOptions {
    /** A live account event (email verification, device requests, renames). */
    onEvent: (event: CloudSocketEvent) => void;
    /** The account snapshot sent right after authentication. */
    onSnapshot: (event: CloudSocketEvent) => void;
    /** The socket closed without being closed locally. */
    onFailure: () => void;
}

/**
 * Opens an authenticated stream of account events.
 *
 * The socket authenticates with its first frame, using the same signature
 * scheme as signed requests over an empty body: the server checks the device
 * key and timestamp, then sends a snapshot followed by live events.
 */
export function openCloudEvents(options: CloudEventsOptions): {close: () => void} {
    const url = new URL(EVENTS_PATH, defaultBaseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocket(url.toString());
    let closed = false;
    const fail = () => {
        if (!closed) {
            closed = true;
            options.onFailure();
        }
    };
    socket.addEventListener('open', () => {
        const timestamp = Math.floor(Date.now() / 1000);
        const message = new Uint8Array(8);
        new DataView(message.buffer).setBigInt64(0, BigInt(timestamp), false);
        socket.send(JSON.stringify({
            public_key: crypto.uint8ArrayToHex(crypto.public_key()),
            timestamp,
            signature: crypto.uint8ArrayToHex(crypto.sign_message(message, encoder.encode(EVENTS_PATH))),
        }));
    });
    socket.addEventListener('message', (event) => {
        let parsed: CloudSocketEvent;
        try {
            parsed = JSON.parse(String(event.data));
        } catch {
            return;
        }
        if (parsed.kind === 'snapshot') options.onSnapshot(parsed);
        else options.onEvent(parsed);
    });
    socket.addEventListener('error', fail);
    socket.addEventListener('close', fail);
    return {
        close: () => {
            closed = true;
            try {
                socket.close();
            } catch {
                // Already closed.
            }
        },
    };
}
