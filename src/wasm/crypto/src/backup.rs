//! Client-side backup encryption. The key is derived from the password and
//! account salt, and never leaves WASM memory.
use std::cell::RefCell;

use aes_gcm::{
    Aes256Gcm, Nonce,
    aead::{Aead, KeyInit},
};
use argon2::Argon2;
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

/// Format: magic || 12 byte nonce || AES-256-GCM ciphertext
const MAGIC: &[u8] = b"GTBK\x01";
const NONCE_LEN: usize = 12;

thread_local! {
    static BACKUP_KEY: RefCell<Option<Zeroizing<[u8; 32]>>> = const { RefCell::new(None) };
}

fn derive_key(password: &[u8], account_salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    if password.is_empty() || account_salt.len() != 16 {
        return Err("invalid backup key input");
    }
    let salt = [b"granolatabs-backup-v1".as_slice(), account_salt].concat();
    let mut key = Zeroizing::new([0; 32]);
    Argon2::default()
        .hash_password_into(password, &salt, key.as_mut())
        .map_err(|_| "backup key derivation failed")?;
    Ok(key)
}

fn seal(data: &[u8], key: &[u8; 32]) -> Result<Vec<u8>, &'static str> {
    let mut nonce = [0; NONCE_LEN];
    getrandom::getrandom(&mut nonce).map_err(|_| "random generator unavailable")?;
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "invalid key")?;
    let ciphertext = cipher
        .encrypt(&Nonce::try_from(&nonce[..]).map_err(|_| "invalid nonce")?, data)
        .map_err(|_| "backup encryption failed")?;
    Ok([MAGIC, &nonce, &ciphertext].concat())
}

fn open(blob: &[u8], key: &[u8; 32]) -> Result<Vec<u8>, &'static str> {
    let body = blob.strip_prefix(MAGIC).ok_or("unsupported backup format")?;
    if body.len() < NONCE_LEN {
        return Err("backup is truncated");
    }
    let (nonce, ciphertext) = body.split_at(NONCE_LEN);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| "invalid key")?;
    cipher
        .decrypt(&Nonce::try_from(nonce).map_err(|_| "invalid nonce")?, ciphertext)
        .map_err(|_| "backup could not be decrypted")
}

fn with_key<T>(
    f: impl FnOnce(&[u8; 32]) -> Result<T, &'static str>,
) -> Result<T, &'static str> {
    BACKUP_KEY.with_borrow(|key| f(key.as_ref().ok_or("backups are locked")?))
}

#[wasm_bindgen]
pub fn set_backup_key(mut password: Vec<u8>, account_salt: Vec<u8>) -> Result<(), JsError> {
    let key = derive_key(&password, &account_salt);
    password.zeroize();
    BACKUP_KEY.set(Some(key.map_err(JsError::new)?));
    Ok(())
}

#[wasm_bindgen]
pub fn has_backup_key() -> bool {
    BACKUP_KEY.with_borrow(Option::is_some)
}

pub fn clear_backup_key() {
    BACKUP_KEY.set(None);
}

#[wasm_bindgen]
pub fn encrypt_backup(mut data: Vec<u8>) -> Result<Vec<u8>, JsError> {
    let result = with_key(|key| seal(&data, key));
    data.zeroize();
    result.map_err(JsError::new)
}

#[wasm_bindgen]
pub fn decrypt_backup(blob: Vec<u8>) -> Result<Vec<u8>, JsError> {
    with_key(|key| open(&blob, key)).map_err(JsError::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SALT: [u8; 16] = [7; 16];

    #[test]
    fn round_trips_only_with_the_same_password_and_salt() {
        let key = derive_key(b"password", &SALT).unwrap();
        let blob = seal(b"private tabs", &key).unwrap();
        assert!(!blob.windows(12).any(|w| w == b"private tabs"));
        assert_eq!(open(&blob, &key).unwrap(), b"private tabs");
        assert!(open(&blob, &derive_key(b"wrong", &SALT).unwrap()).is_err());
        assert!(open(&blob, &derive_key(b"password", &[8; 16]).unwrap()).is_err());
    }

    #[test]
    fn rejects_tampered_or_truncated_backups() {
        let key = derive_key(b"password", &SALT).unwrap();
        let mut blob = seal(b"data", &key).unwrap();
        *blob.last_mut().unwrap() ^= 1;
        assert!(open(&blob, &key).is_err());
        assert!(open(MAGIC, &key).is_err());
    }
}
