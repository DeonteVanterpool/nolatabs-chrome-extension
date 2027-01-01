//! This module handles all MLS (messaging layer security) operations. It is based around the
//! OpenMLS library.
//!
//! `get_storage` can be used to get the *encrypted* provider storage object. this is helpful to be able to
//! persiste it.
//! `load_storage` can be used to load an encrypted storage object from your persisted storage.
//!
//! Be sure to use `init` if loading the library for the first time with no credentials or provider. Or `load_storage` on startup if you already have a provider
//!
//! Be careful with types, as nearly everything is a vector of integers to prevent extra copies used
//! by serde_wasm_bindgen, and to standardize how data is serialized and deserialized.
//!
//! Note: this library is single threaded because Javascript is single threaded. It will most
//! likely panic on multithreaded code

use crate::mls_helpers;
use aes_gcm::{Nonce, aead::Aead};
use ml_dsa::{EncodedSignature, EncodedVerifyingKey, ExpandedSigningKey, Keypair, MlDsa87, Seed, Signature, SigningKey, VerifyingKey};
use openmls::key_packages::KeyPackage as OpenMlsKeyPackage;
use openmls::prelude::tls_codec::Serialize as SerializeOpenMLS;
use openmls::prelude::*;
use openmls_basic_credential::SignatureKeyPair;
use openmls_rust_crypto::OpenMlsRustCrypto;
use openmls_traits::signatures::Signer;
use serde::Deserialize;
use std::cell::RefCell;
use std::ops::Deref;
use zeroize::Zeroize;
use zeroize::ZeroizeOnDrop;
use zeroize::Zeroizing;

use wasm_bindgen::prelude::*;

static CIPHERSUITE: openmls::prelude::Ciphersuite =
    Ciphersuite::MLS_256_MLKEM1024_AES256GCM_SHA512_MLDSA87;

thread_local! {
    static PROVIDER: RefCell<Option<OpenMlsRustCrypto>> = RefCell::new(None);
    static CREDENTIALS: RefCell<Option<Credentials>> = RefCell::new(None);
}

#[wasm_bindgen]
pub struct Credentials {
    cwk: CredentialWithKey,
    skp: SignatureKeyPair,
}

impl ZeroizeOnDrop for Credentials {}

/// Get the provider storage as a JS value. DO NOT PERIST OLD VERSIONS OF THE STORAGE. THIS BREAKS THE OPENMLS SECURITY MODEL.
#[wasm_bindgen]
pub fn get_storage(nonce: &[u8]) -> Result<Vec<u8>, JsError> {
    PROVIDER.with(|p| {
        let p_ref = p.borrow();
        let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;

        let storage = provider.storage().values.read()?;

        let out = oxicode::encode_to_vec(storage.deref())?;

        Ok(crate::aes_encrypt(out, nonce))
    })
}

/// load the provider storage object. the nonce used must be the same nonce originally provided
/// during get_storage

#[wasm_bindgen]
pub fn load_storage(
    storage: &[u8],
    nonce: &[u8],
    public_key: &[u8],
    identity: &[u8],
) -> Result<(), JsError> {
    restore_storage(storage, nonce, public_key, identity).map_err(JsError::from)
}

fn restore_storage(
    storage: &[u8],
    nonce: &[u8],
    public_key: &[u8],
    identity: &[u8],
) -> Result<(), mls_helpers::MlsError> {
    let nonce = Nonce::try_from(nonce).map_err(|_| {
        mls_helpers::MlsError::DeserializationError("Invalid MLS storage nonce".into())
    })?;
    let cipher = unsafe {
        crate::AES_CIPHER
            .as_ref()
            .ok_or_else(|| mls_helpers::MlsError::Unknown("Master key is not available".into()))?
    };
    let plaintext = Zeroizing::new(cipher.decrypt(&nonce, storage).map_err(|_| {
        mls_helpers::MlsError::DeserializationError("Could not decrypt MLS storage".into())
    })?);
    let provider = OpenMlsRustCrypto::default();
    {
        let mut values = provider
            .storage()
            .values
            .write()
            .map_err(|_| mls_helpers::MlsError::Unknown("MLS storage is unavailable".into()))?;
        *values = oxicode::decode_value(&plaintext).map_err(|_| {
            mls_helpers::MlsError::DeserializationError("Invalid MLS storage".into())
        })?;
    }
    let skp = SignatureKeyPair::read(
        provider.storage(),
        public_key,
        CIPHERSUITE.signature_algorithm(),
    );
    let Some(skp) = skp else {
        let mut values = provider
            .storage()
            .values
            .write()
            .map_err(|_| mls_helpers::MlsError::Unknown("MLS storage is unavailable".into()))?;
        for (mut key, mut value) in values.drain() {
            key.zeroize();
            value.zeroize();
        }
        return Err(mls_helpers::MlsError::NoSkp);
    };
    let cwk = CredentialWithKey {
        credential: BasicCredential::new(identity.to_vec()).into(),
        signature_key: public_key.into(),
    };
    clear_mls()?;
    PROVIDER.with(|p| *p.borrow_mut() = Some(provider));
    CREDENTIALS.with(|c| *c.borrow_mut() = Some(Credentials { skp, cwk }));
    Ok(())
}

/// returns public key
#[wasm_bindgen]
pub fn init(identity: &[u8]) -> Result<Vec<u8>, JsError> {
    default_provider()?;

    let credential = BasicCredential::new(identity.to_vec());
    let signature_keys = SignatureKeyPair::new(CIPHERSUITE.signature_algorithm())?;
    let public_key = signature_keys.public().to_vec();

    PROVIDER.with(|p| {
        let p_ref = p.borrow();
        let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
        signature_keys.store(provider.storage())?;
        Ok::<(), JsError>(())
    })?;
    read_keypair(&public_key, credential)?;
    Ok(public_key)
}

fn derive_device_key(
    password: &[u8],
    account_salt: &[u8; 16],
    device_salt: &[u8; 16],
) -> Result<SignatureKeyPair, argon2::Error> {
    let mut salt = Vec::from(b"granolatabs-device-signing-v1".as_slice());
    salt.extend_from_slice(account_salt);
    salt.extend_from_slice(device_salt);
    let mut seed_bytes = Zeroizing::new([0u8; 32]);
    let params = argon2::Params::new(19 * 1024, 2, 1, Some(seed_bytes.len()))?;
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
        .hash_password_into(password, &salt, seed_bytes.as_mut())?;
    let seed: &Seed = seed_bytes
        .as_slice()
        .try_into()
        .expect("seed has the required length");
    let key = SigningKey::<MlDsa87>::from_seed(seed);
    Ok(SignatureKeyPair::from_raw(
        CIPHERSUITE.signature_algorithm(),
        seed_bytes.to_vec(),
        key.verifying_key().encode().to_vec(),
    ))
}

#[wasm_bindgen]
pub struct CloudDevice {
    keypair: SignatureKeyPair,
}

#[wasm_bindgen]
impl CloudDevice {
    #[wasm_bindgen(constructor)]
    pub fn new(
        password: Vec<u8>,
        account_salt: &[u8],
        device_salt: &[u8],
    ) -> Result<CloudDevice, JsError> {
        let password = Zeroizing::new(password);
        if password.is_empty() {
            return Err(JsError::new("Password must not be empty"));
        }
        let account_salt: &[u8; 16] = account_salt
            .try_into()
            .map_err(|_| JsError::new("Account salt must be 16 bytes"))?;
        let device_salt: &[u8; 16] = device_salt
            .try_into()
            .map_err(|_| JsError::new("Device salt must be 16 bytes"))?;
        let keypair = derive_device_key(&password, account_salt, device_salt)
            .map_err(|e| JsError::new(&format!("Could not derive device key: {e}")))?;
        Ok(Self { keypair })
    }

    pub fn public_key(&self) -> Vec<u8> {
        self.keypair.public().to_vec()
    }

    pub fn sign(&self, message: &[u8], context: &[u8]) -> Result<Vec<u8>, JsError> {
        sign_keypair_with_context(&self.keypair, message, context)
    }

    pub fn activate(&self, identity: &[u8]) -> Result<(), JsError> {
        let public_key = self.keypair.public();
        let current = CREDENTIALS.with(|c| {
            c.borrow()
                .as_ref()
                .map(|existing| existing.skp.public() == public_key)
        });
        if let Some(matches) = current {
            return if matches {
                Ok(())
            } else {
                Err(JsError::new("A different MLS credential is already active"))
            };
        }
        if PROVIDER.with(|p| p.borrow().is_none()) {
            default_provider()?;
        }
        PROVIDER.with(|p| {
            let p_ref = p.borrow();
            let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
            self.keypair.store(provider.storage())?;
            Ok::<(), JsError>(())
        })?;
        read_keypair(public_key, BasicCredential::new(identity.to_vec()))?;
        Ok(())
    }
}

/// returns the key package
#[wasm_bindgen]
pub fn generate_key_package() -> Result<Vec<u8>, JsError> {
    PROVIDER.with(|p| {
        CREDENTIALS.with(|c| {
            let p_ref = p.borrow();
            let c_ref = c.borrow();
            let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
            let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;

            Ok(OpenMlsKeyPackage::builder()
                .build(
                    CIPHERSUITE,
                    provider,
                    &credentials.skp,
                    credentials.cwk.clone(),
                )?
                .key_package()
                .tls_serialize_detached()?)
        })
    })
}

#[wasm_bindgen]
pub fn create_group() -> Result<Vec<u8>, JsError> {
    let group_config = MlsGroupCreateConfig::builder()
        .ciphersuite(CIPHERSUITE)
        .build();

    PROVIDER.with(|p| {
        CREDENTIALS.with(|c| {
            let p_ref = p.borrow();
            let c_ref = c.borrow();
            let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
            let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;

            Ok(MlsGroup::new(
                provider,
                &credentials.skp,
                &group_config,
                credentials.cwk.clone(),
            )?
            .group_id()
            .tls_serialize_detached()?)
        })
    })
}

/// get the public key currently stored
#[wasm_bindgen]
pub fn get_public_key() -> Result<Vec<u8>, JsError> {
    CREDENTIALS.with(|c| {
        let c_ref = c.borrow();
        let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;
        Ok(credentials.skp.public().to_vec())
    })
}

#[wasm_bindgen]
pub fn mls_initialized() -> bool {
    CREDENTIALS.with(|c| c.borrow().is_some())
}

#[wasm_bindgen]
pub fn get_mls_identity() -> Result<Vec<u8>, JsError> {
    CREDENTIALS.with(|c| {
        let c_ref = c.borrow();
        let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;
        let credential = BasicCredential::try_from(credentials.cwk.credential.clone())
            .map_err(|_| JsError::new("Unsupported MLS credential"))?;
        Ok(credential.identity().to_vec())
    })
}

pub(crate) fn clear_mls() -> Result<(), mls_helpers::MlsError> {
    CREDENTIALS.with(|c| *c.borrow_mut() = None);
    PROVIDER.with(|p| {
        let mut provider = p.borrow_mut();
        if let Some(active) = provider.as_ref() {
            let mut values =
                active.storage().values.write().map_err(|_| {
                    mls_helpers::MlsError::Unknown("MLS storage is unavailable".into())
                })?;
            for (mut key, mut value) in values.drain() {
                key.zeroize();
                value.zeroize();
            }
        }
        *provider = None;
        Ok(())
    })
}

/// sign a message with the current credentials. returns the signature as a vector of bytes
#[wasm_bindgen]
pub fn sign(message: &[u8]) -> Result<Vec<u8>, JsError> {
    CREDENTIALS.with(|c| {
        let c_ref = c.borrow();
        let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;
        let signature = credentials
            .skp
            .sign(message)
            .map_err(|e| JsError::new(&format!("Signing failed: {e:?}")))?;
        Ok(signature)
    })
}

#[derive(Deserialize)]
struct SerializedSigningKey {
    private: Vec<u8>,
}

fn sign_keypair_with_context(
    keypair: &SignatureKeyPair,
    message: &[u8],
    context: &[u8],
) -> Result<Vec<u8>, JsError> {
    // OpenMLS exposes empty-context signing only, so read its serialized ML-DSA seed temporarily.
    let mut serialized_key = serde_json::to_vec(keypair)
        .map_err(|e| JsError::new(&format!("Could not serialize signing key: {e}")))?;
    let key_material = serde_json::from_slice::<SerializedSigningKey>(&serialized_key);
    serialized_key.zeroize();
    let mut key_material = key_material
        .map_err(|e| JsError::new(&format!("Could not read signing key: {e}")))?
        .private;

    let result = (|| {
        let seed: &Seed = key_material
            .as_slice()
            .try_into()
            .map_err(|_| JsError::new("Invalid ML-DSA-87 signing key length"))?;
        let signature = ExpandedSigningKey::<MlDsa87>::from_seed(seed)
            .sign_deterministic(message, context)
            .map_err(|e| JsError::new(&format!("Signing failed: {e:?}")))?;
        Ok(signature.encode().to_vec())
    })();
    key_material.zeroize();
    result
}

/// Sign with the request path as the ML-DSA context used by the backend.
#[wasm_bindgen]
pub fn sign_with_context(message: &[u8], context: &[u8]) -> Result<Vec<u8>, JsError> {
    CREDENTIALS.with(|c| {
        let c_ref = c.borrow();
        let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;
        sign_keypair_with_context(&credentials.skp, message, context)
    })
}

/// Verifies an ML-DSA-87 signature over a message with a context. Used to
/// check device signatures on end-to-end authorization transcripts.
#[wasm_bindgen]
pub fn verify_device_signature(
    public_key: &[u8],
    message: &[u8],
    signature: &[u8],
    context: &[u8],
) -> Result<bool, JsError> {
    let encoded_key: &EncodedVerifyingKey<MlDsa87> = public_key
        .try_into()
        .map_err(|_| JsError::new("Invalid device public key"))?;
    let encoded_signature: &EncodedSignature<MlDsa87> = signature
        .try_into()
        .map_err(|_| JsError::new("Invalid device signature"))?;
    let verifying_key = VerifyingKey::<MlDsa87>::decode(encoded_key);
    let signature = Signature::<MlDsa87>::decode(encoded_signature)
        .ok_or_else(|| JsError::new("Invalid device signature"))?;
    Ok(verifying_key.verify_with_context(message, context, &signature))
}

#[cfg(test)]
mod signing_tests {
    use super::*;
    use fips204::traits::{SerDes, Verifier};
    use ml_dsa::{EncodedSignature, EncodedVerifyingKey, Signature, VerifyingKey};

    static MASTER_KEY_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn device_key_is_reproducible_and_device_specific() {
        let account_salt = [1; 16];
        let first = derive_device_key(b"test password", &account_salt, &[2; 16]).unwrap();
        let restored = derive_device_key(b"test password", &account_salt, &[2; 16]).unwrap();
        let other_device = derive_device_key(b"test password", &account_salt, &[3; 16]).unwrap();
        let other_account = derive_device_key(b"test password", &[4; 16], &[2; 16]).unwrap();
        let wrong_password = derive_device_key(b"wrong password", &account_salt, &[2; 16]).unwrap();

        assert_eq!(first.public(), restored.public());
        assert_ne!(first.public(), other_device.public());
        assert_ne!(first.public(), other_account.public());
        assert_ne!(first.public(), wrong_password.public());

        let mut salt = Vec::from(b"granolatabs-device-signing-v1".as_slice());
        salt.extend_from_slice(&account_salt);
        salt.extend_from_slice(&[2; 16]);
        let mut previous_seed = Zeroizing::new([0u8; 32]);
        argon2::Argon2::default()
            .hash_password_into(b"test password", &salt, previous_seed.as_mut())
            .unwrap();
        let previous_key =
            SigningKey::<MlDsa87>::from_seed(previous_seed.as_slice().try_into().unwrap());
        assert_eq!(
            first.public(),
            previous_key.verifying_key().encode().as_slice()
        );
    }

    #[test]
    fn candidate_device_signs_without_replacing_active_credentials() {
        let active = init(b"existing identity").unwrap();
        let group = create_group().unwrap();
        let candidate = CloudDevice::new(b"test password".to_vec(), &[1; 16], &[2; 16]).unwrap();
        let signature = candidate.sign(b"request", b"/auth/login").unwrap();
        let public = candidate.public_key();
        let encoded_key: &EncodedVerifyingKey<MlDsa87> = public.as_slice().try_into().unwrap();
        let encoded_signature: &EncodedSignature<MlDsa87> =
            signature.as_slice().try_into().unwrap();
        let signature = Signature::<MlDsa87>::decode(encoded_signature).unwrap();
        assert!(
            VerifyingKey::<MlDsa87>::decode(encoded_key).verify_with_context(
                b"request",
                b"/auth/login",
                &signature
            )
        );
        let server_key =
            fips204::ml_dsa_87::PublicKey::try_from_bytes(public.as_slice().try_into().unwrap())
                .unwrap();
        let server_signature = signature.encode();
        assert!(server_key.verify(
            b"request",
            server_signature.as_slice().try_into().unwrap(),
            b"/auth/login",
        ));
        assert_eq!(get_public_key().unwrap(), active);
        let group = mls_helpers::group_id_from_bytes(&group).unwrap();
        assert!(get_group(&group).unwrap().is_some());
    }

    #[test]
    fn reactivating_same_device_preserves_mls_state() {
        let candidate = CloudDevice::new(b"test password".to_vec(), &[4; 16], &[5; 16]).unwrap();
        candidate.activate(b"identity").unwrap();
        let group = create_group().unwrap();
        candidate.activate(b"another identity").unwrap();
        assert_eq!(get_mls_identity().unwrap(), b"identity");
        let group = mls_helpers::group_id_from_bytes(&group).unwrap();
        assert!(get_group(&group).unwrap().is_some());
        clear_mls().unwrap();
    }

    #[test]
    fn clearing_mls_drops_credentials_and_provider() {
        init(b"existing identity").unwrap();
        assert_eq!(get_mls_identity().unwrap(), b"existing identity");
        clear_mls().unwrap();
        assert!(!mls_initialized());
        assert!(PROVIDER.with(|p| p.borrow().is_none()));
    }

    #[test]
    fn encrypted_storage_restores_mls_after_logout() {
        let _lock = MASTER_KEY_TEST_LOCK.lock().unwrap();
        let master_key = vec![7; 32];
        let nonce = [8; 12];
        crate::set_master_key(master_key.clone());
        crate::argon2_set_password(b"test password".to_vec(), vec![3; 16]);
        let public_key = init(b"existing identity").unwrap();
        let group = create_group().unwrap();
        let encrypted = get_storage(&nonce).unwrap();
        crate::log_out().unwrap();
        assert!(!crate::logged_in());
        assert!(!mls_initialized());
        assert!(
            unsafe { crate::MASTER_KEY_BUF }
                .iter()
                .all(|byte| *byte == 0)
        );
        assert!(unsafe { crate::KEK_BUF }.iter().all(|byte| *byte == 0));
        crate::set_master_key(master_key);
        load_storage(&encrypted, &nonce, &public_key, b"existing identity").unwrap();
        let group = mls_helpers::group_id_from_bytes(&group).unwrap();
        assert!(get_group(&group).unwrap().is_some());
        crate::log_out().unwrap();
    }

    #[test]
    fn invalid_storage_does_not_replace_active_mls_state() {
        let _lock = MASTER_KEY_TEST_LOCK.lock().unwrap();
        crate::set_master_key(vec![7; 32]);
        let public_key = init(b"existing identity").unwrap();
        let group = create_group().unwrap();
        let nonce = [8; 12];
        let mut encrypted = get_storage(&nonce).unwrap();
        encrypted[0] ^= 1;
        assert!(restore_storage(&encrypted, &nonce, &public_key, b"existing identity").is_err());
        assert_eq!(get_public_key().unwrap(), public_key);
        let group = mls_helpers::group_id_from_bytes(&group).unwrap();
        assert!(get_group(&group).unwrap().is_some());
        crate::log_out().unwrap();
    }

    #[test]
    fn signs_with_the_requested_context() {
        let seed = Seed::default();
        let key = SigningKey::<MlDsa87>::from_seed(&seed);
        let public_key = key.verifying_key().encode().to_vec();
        let keypair =
            SignatureKeyPair::from_raw(SignatureScheme::MLDSA87, seed.to_vec(), public_key.clone());
        let message = b"request body";
        let context = b"/auth/me";
        let signature = sign_keypair_with_context(&keypair, message, context).unwrap();

        let encoded_public_key: &EncodedVerifyingKey<MlDsa87> =
            public_key.as_slice().try_into().unwrap();
        let verifying_key = VerifyingKey::<MlDsa87>::decode(encoded_public_key);
        let encoded_signature: &EncodedSignature<MlDsa87> =
            signature.as_slice().try_into().unwrap();
        let signature = Signature::<MlDsa87>::decode(encoded_signature).unwrap();

        assert!(verifying_key.verify_with_context(message, context, &signature));
        assert!(!verifying_key.verify_with_context(message, b"/backup/list", &signature));
    }
}

/// returns serialized welcome message (Vec<u8>). The key package has to be retrieved from the other user in some way. Most likely via a server storing key packages for users
#[wasm_bindgen]
pub fn invite(kpkg_bytes: &[u8], group_id: &[u8]) -> Result<Vec<u8>, JsError> {
    let kpkg = mls_helpers::key_package_from_bytes(kpkg_bytes)?;
    let group_id = mls_helpers::group_id_from_bytes(group_id)?;
    let mut group = get_group(&group_id)?.ok_or_else(|| JsError::new("Error finding group"))?;

    PROVIDER.with(|p| {
        CREDENTIALS.with(|c| {
            let p_ref = p.borrow();
            let c_ref = c.borrow();
            let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
            let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;

            let (_m, welcome_out, _gi) =
                group.add_members(provider, &credentials.skp, core::slice::from_ref(&kpkg))?;
            group.merge_pending_commit(provider)?;
            Ok(welcome_out.tls_serialize_detached()?)
        })
    })
}

/// Export the ratchet tree for a given groupId. Returns the tree serialized as bytes.
#[wasm_bindgen]
pub fn export_ratchet_tree(group_id_bytes: &[u8]) -> Result<Vec<u8>, JsError> {
    let group_id: GroupId = mls_helpers::group_id_from_bytes(group_id_bytes)?;
    let group = get_group(&group_id)?.ok_or_else(|| JsError::new("Error finding group"))?;

    // Export the ratchet tree and TLS serialize it to bytes
    let tree = group.export_ratchet_tree();
    let tree_bytes = tree
        .tls_serialize_detached()
        .map_err(|e| JsError::new(&format!("Failed to serialize ratchet tree: {:?}", e)))?;

    Ok(tree_bytes)
}

/// accepts an external invitation to join a group. returns serialized group id
#[wasm_bindgen]
pub fn accept_invitation(welcome_bytes: &[u8], tree_bytes: &[u8]) -> Result<Vec<u8>, JsError> {
    let tree: RatchetTreeIn = mls_helpers::ratchet_tree_from_bytes(tree_bytes)?;
    let welcome = mls_helpers::welcome_message_from_bytes(welcome_bytes)?;

    PROVIDER.with(|p| {
        let p_ref = p.borrow();
        let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
        let staged_join = StagedWelcome::new_from_welcome(
            provider,
            &MlsGroupJoinConfig::default(),
            welcome,
            Some(tree),
        )?;
        let group = staged_join.into_group(provider)?;
        Ok(group.group_id().tls_serialize_detached()?)
    })
}

/// message should be passed as an argument. returns the message if it was an application message.
/// otherwise, if it was a pending proposal, it merges the staged commit, and returns None
#[wasm_bindgen]
pub fn process_message(group_id_bytes: &[u8], message: &[u8]) -> Result<Option<Vec<u8>>, JsError> {
    let group_id = mls_helpers::group_id_from_bytes(group_id_bytes)?;
    let mut group = get_group(&group_id)?.ok_or(JsError::new("No group found"))?;

    PROVIDER.with(|p| {
        let p_ref = p.borrow();
        let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
        let processed_message =
            group.process_message(provider, mls_helpers::message_from_bytes(message)?)?;
        let message_content = processed_message.into_content();

        match message_content {
            ProcessedMessageContent::ApplicationMessage(m) => Ok(Some(m.into_bytes())),
            ProcessedMessageContent::StagedCommitMessage(s) => {
                group.merge_staged_commit(provider, *s)?;
                Ok(None)
            }
            _ => Err(JsError::new("unexpected message type")),
        }
    })
}

/// encrypt a message to a group. returns the encrypted message as a vector of bytes
#[wasm_bindgen]
pub fn encrypt_message(group_id_bytes: &[u8], message: &[u8]) -> Result<Vec<u8>, JsError> {
    let group_id = mls_helpers::group_id_from_bytes(group_id_bytes)?;
    let mut group = get_group(&group_id)?.ok_or(JsError::new("Error finding group"))?;

    PROVIDER.with(|p| {
        CREDENTIALS.with(|c| {
            let p_ref = p.borrow();
            let c_ref = c.borrow();
            let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
            let credentials = c_ref.as_ref().ok_or(mls_helpers::MlsError::NoCredentials)?;
            let mls_message_out = group.create_message(provider, &credentials.skp, message)?;
            Ok(mls_message_out.tls_serialize_detached()?)
        })
    })
}

fn get_group(id: &GroupId) -> Result<Option<MlsGroup>, mls_helpers::MlsError> {
    PROVIDER.with(|p| {
        let p_ref = p.borrow();
        let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
        Ok(MlsGroup::load(provider.storage(), id)
            .map_err(|e| mls_helpers::MlsError::Unknown(e.to_string()))?)
    })
}

fn default_provider() -> Result<(), mls_helpers::MlsError> {
    PROVIDER.with(|p| *p.borrow_mut() = Some(OpenMlsRustCrypto::default()));
    Ok(())
}

fn read_keypair(
    public_key: &[u8],
    credential: BasicCredential,
) -> Result<(), mls_helpers::MlsError> {
    PROVIDER.with(|p| {
        CREDENTIALS.with(|c| {
            let p_ref = p.borrow();
            let provider = p_ref.as_ref().ok_or(mls_helpers::MlsError::NoProvider)?;
            let skp = SignatureKeyPair::read(
                provider.storage(),
                public_key,
                CIPHERSUITE.signature_algorithm(),
            )
            .ok_or(mls_helpers::MlsError::NoSkp)?;
            let cwk = CredentialWithKey {
                credential: credential.into(),
                signature_key: public_key.into(),
            };
            *c.borrow_mut() = Some(Credentials { skp, cwk });
            Ok(())
        })
    })
}
