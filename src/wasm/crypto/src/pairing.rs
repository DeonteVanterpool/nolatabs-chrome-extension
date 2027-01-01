//! Device-pairing key. The key is derived from the account password and the
//! account salt, and never leaves WASM memory. Devices on an account use it to
//! authenticate enrollment and approval transcripts end to end, so the server
//! cannot forge a device authorization. See documentation/data.md.

use argon2::Argon2;
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::cell::RefCell;
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

type HmacSha256 = Hmac<Sha256>;

/// Domain separation from the backup and device-signing keys.
const SALT_PREFIX: &[u8] = b"granolatabs-pairing-v1";
const CONFIRMATION_DOMAIN: &[u8] = b"granolatabs-device-confirmation-v1";

thread_local! {
    static PAIRING_KEY: RefCell<Option<Zeroizing<[u8; 32]>>> = const { RefCell::new(None) };
}

fn derive_key(password: &[u8], account_salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, &'static str> {
    if password.is_empty() || account_salt.len() != 16 {
        return Err("invalid pairing key input");
    }
    let salt = [SALT_PREFIX, account_salt].concat();
    let mut key = Zeroizing::new([0; 32]);
    Argon2::default()
        .hash_password_into(password, &salt, key.as_mut())
        .map_err(|_| "pairing key derivation failed")?;
    Ok(key)
}

fn with_key<T>(f: impl FnOnce(&[u8; 32]) -> Result<T, &'static str>) -> Result<T, &'static str> {
    PAIRING_KEY.with_borrow(|key| f(key.as_ref().ok_or("the pairing key is locked")?))
}

fn mac(data: &[u8]) -> Result<Vec<u8>, &'static str> {
    with_key(|key| {
        let mut mac = HmacSha256::new_from_slice(key).map_err(|_| "invalid pairing key")?;
        mac.update(data);
        Ok(mac.finalize().into_bytes().to_vec())
    })
}

fn verify_mac(data: &[u8], expected: &[u8]) -> Result<bool, &'static str> {
    with_key(|key| {
        let mut mac = HmacSha256::new_from_slice(key).map_err(|_| "invalid pairing key")?;
        mac.update(data);
        Ok(mac.verify_slice(expected).is_ok())
    })
}

fn confirmation_code(transcript: &[u8]) -> Result<String, &'static str> {
    with_key(|key| {
        let mut mac = HmacSha256::new_from_slice(key).map_err(|_| "invalid pairing key")?;
        mac.update(CONFIRMATION_DOMAIN);
        mac.update(transcript);
        let tag = mac.finalize().into_bytes();
        let mut value = [0u8; 8];
        value.copy_from_slice(&tag[..8]);
        let number = u64::from_be_bytes(value) % 1_000_000;
        Ok(format!("{number:06}"))
    })
}

#[wasm_bindgen]
pub fn set_pairing_key(mut password: Vec<u8>, account_salt: Vec<u8>) -> Result<(), JsError> {
    let key = derive_key(&password, &account_salt);
    password.zeroize();
    PAIRING_KEY.set(Some(key.map_err(JsError::new)?));
    Ok(())
}

#[wasm_bindgen]
pub fn has_pairing_key() -> bool {
    PAIRING_KEY.with_borrow(Option::is_some)
}

#[wasm_bindgen]
pub fn clear_pairing_key() {
    PAIRING_KEY.set(None);
}

/// HMAC-SHA-256 over the canonical transcript with the pairing key.
#[wasm_bindgen]
pub fn pairing_mac(data: Vec<u8>) -> Result<Vec<u8>, JsError> {
    mac(&data).map_err(JsError::new)
}

#[wasm_bindgen]
pub fn verify_pairing_mac(data: Vec<u8>, expected: Vec<u8>) -> Result<bool, JsError> {
    verify_mac(&data, &expected).map_err(JsError::new)
}

/// Derives the six-digit out-of-band confirmation code for an enrollment
/// transcript. The code is only a UI confirmation; the pairing MAC is the
/// security boundary.
#[wasm_bindgen]
pub fn pairing_confirmation_code(transcript: Vec<u8>) -> Result<String, JsError> {
    confirmation_code(&transcript).map_err(JsError::new)
}

#[cfg(test)]
mod tests {
    use super::*;

    const SALT: [u8; 16] = [7; 16];

    #[test]
    fn key_is_reproducible_and_domain_separated() {
        let key = derive_key(b"password", &SALT).unwrap();
        assert_eq!(key.as_slice(), derive_key(b"password", &SALT).unwrap().as_slice());
        assert_ne!(key.as_slice(), derive_key(b"password", &[8; 16]).unwrap().as_slice());
        assert_ne!(key.as_slice(), derive_key(b"other", &SALT).unwrap().as_slice());
    }

    #[test]
    fn mac_verifies_only_with_the_same_key_and_data() {
        PAIRING_KEY.set(Some(derive_key(b"password", &SALT).unwrap()));
        let tag = mac(b"transcript").unwrap();
        assert!(verify_mac(b"transcript", &tag).unwrap());
        assert!(!verify_mac(b"other", &tag).unwrap());
        assert_eq!(confirmation_code(b"transcript").unwrap().len(), 6);
        PAIRING_KEY.set(None);
        assert!(mac(b"transcript").is_err());
    }

    #[test]
    fn different_transcripts_derive_different_codes() {
        PAIRING_KEY.set(Some(derive_key(b"password", &SALT).unwrap()));
        let first = confirmation_code(b"request one").unwrap();
        let second = confirmation_code(b"request two").unwrap();
        assert_ne!(first, second);
        assert!(first.bytes().all(|byte| byte.is_ascii_digit()));
        PAIRING_KEY.set(None);
    }
}
