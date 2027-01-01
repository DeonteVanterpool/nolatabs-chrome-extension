import {log_out, get_public_key, sign, sign_with_context, argon2_verify_password, argon2_set_password, logged_in, aes_encrypt, aes_decrypt, Packet, set_master_key, aes_encrypt_kek, aes_decrypt_kek, init, get_storage, load_storage, mls_initialized, get_mls_identity, CloudDevice, set_backup_key, has_backup_key, encrypt_backup, decrypt_backup, set_pairing_key, has_pairing_key, clear_pairing_key, pairing_mac, verify_pairing_mac, pairing_confirmation_code, verify_device_signature} from 'src/wasm/crypto/pkg/crypto.js';
import type {CloudCredentials, MlsSnapshot} from '../db/storage';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export async function encrypt(data: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
    return aes_encrypt(data, nonce);
}

export async function decrypt(ciphertext: Uint8Array, nonce: Uint8Array): Promise<Packet> {
    return aes_decrypt(ciphertext, nonce);
}

export async function encrypt_kek(data: Uint8Array, nonce: Uint8Array): Promise<Uint8Array> {
    return aes_encrypt_kek(data, nonce);
}

export async function decrypt_kek(data: Uint8Array, nonce: Uint8Array) {
    return aes_decrypt_kek(data, nonce);
}

export async function sha2Hash(data: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>));
}

export async function sha2Verify(data: Uint8Array, hash: Uint8Array): Promise<boolean> {
    const digest = await sha2Hash(data);
    if (digest.length !== hash.length) return false;
    for (let i = 0; i < digest.length; i++) {
        if (digest[i] !== hash[i]) return false;
    }
    return true;
}

/** 
 * Takes in password and salt. Returns a verification key, which can be used with passwordVerify
 * */
export async function argon2HashMasterKey(password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
    return argon2_set_password(password, salt);
}

export async function setMasterKey(masterkey: Uint8Array): Promise<void> {
    set_master_key(masterkey);
}

export function uuid(): string {
    return crypto.randomUUID();
}

export async function isLoggedIn() {
    return logged_in();
}

export async function logOut() {
    return log_out();
}

export function setBackupKey(password: Uint8Array, accountSalt: Uint8Array): void {
    set_backup_key(password, accountSalt);
}

export function hasBackupKey(): boolean {
    return has_backup_key();
}

/**
 * Derives the device-pairing key from the password and account salt and keeps
 * it in WASM memory. It authenticates device authorization transcripts end to
 * end and is never exposed to JavaScript or the server.
 */
export function setPairingKey(password: Uint8Array, accountSalt: Uint8Array): void {
    set_pairing_key(password, accountSalt);
}

export function hasPairingKey(): boolean {
    return has_pairing_key();
}

export function clearPairingKey(): void {
    clear_pairing_key();
}

export function pairingMac(data: Uint8Array): Uint8Array {
    return pairing_mac(data);
}

export function verifyPairingMac(data: Uint8Array, mac: Uint8Array): boolean {
    return verify_pairing_mac(data, mac);
}

export function pairingConfirmationCode(transcript: Uint8Array): string {
    return pairing_confirmation_code(transcript);
}

export function verifyDeviceSignature(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array, context: Uint8Array): boolean {
    return verify_device_signature(publicKey, message, signature, context);
}

export function encryptBackup(data: Uint8Array): Uint8Array {
    return encrypt_backup(data);
}

export function decryptBackup(data: Uint8Array): Uint8Array {
    return decrypt_backup(data);
}

export function hasMlsCredentials(): boolean {
    return mls_initialized();
}

export function captureMlsSnapshot(): MlsSnapshot | undefined {
    if (!mls_initialized()) return undefined;
    const nonce = generateSalt(12);
    return {
        ciphertext: get_storage(nonce),
        nonce,
        publicKey: get_public_key(),
        identity: get_mls_identity(),
    };
}

export function restoreMlsSnapshot(snapshot: MlsSnapshot): void {
    load_storage(snapshot.ciphertext, snapshot.nonce, snapshot.publicKey, snapshot.identity);
}

export function restoreCloudDevice(password: Uint8Array, credentials: CloudCredentials, snapshot?: MlsSnapshot): void {
    const device = new CloudDevice(password, credentials.accountSalt, credentials.deviceSalt);
    try {
        const key = device.public_key();
        if (key.length !== credentials.publicKey.length || !key.every((value, i) => value === credentials.publicKey[i])) {
            throw new Error("Cloud device credentials do not match this password");
        }
        if (!snapshot) {
            throw new Error("Saved MLS state is missing; cloud recovery is required");
        }
        if (key.length !== snapshot.publicKey.length || !key.every((value, i) => value === snapshot.publicKey[i])) {
            throw new Error("Saved MLS state belongs to a different device");
        }
        restoreMlsSnapshot(snapshot);
    } finally {
        device.free();
    }
}

export async function passwordVerify(password: Uint8Array, against: Uint8Array, salt: Uint8Array): Promise<boolean> {
    return argon2_verify_password(password, against, salt);
}

export function hookLogin(f: () => void) {
    const handler = (changes: {[key: string]: chrome.storage.StorageChange}) => {
        if (changes["masterKey"]) {
            console.log("hookLogin triggered")
            f();
        }
    };
    chrome.storage.session.onChanged.addListener(handler);
    return () => chrome.storage.session.onChanged.removeListener(handler);
}

export function encode(data: string): Uint8Array {
    return encoder.encode(data);
}

export function decode(data: Uint8Array): string {
    return decoder.decode(data);
}

/**
* Generate a salt of length bytes using the Web Crypto API. The default length is 16 bytes (128 bits). 
* @param [length=16] The length of the salt in bytes. Must be a positive integer.
* */
export function generateSalt(length = 16): Uint8Array {
    const array = new Uint8Array(length);
    return crypto.getRandomValues(array);
}

export function uint8ArrayToBase64(data: Uint8Array): string {
    let binary = '';
    for (let i = 0; i < data.length; i++) {
        binary += String.fromCharCode(data[i]);
    }
    return btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
}

export function public_key(): Uint8Array {
    return get_public_key();
}

export function sign_message(data: Uint8Array, context?: Uint8Array): Uint8Array {
    return context ? sign_with_context(data, context) : sign(data);
}

export function uint8ArrayToHex(arr: Uint8Array): string {
    return Array.from(arr, function (byte) {
        return ('0' + (byte & 0xFF).toString(16)).slice(-2);
    }).join('')
}

export function initialize(identity: Uint8Array) {
    return init(identity);
}
