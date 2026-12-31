use opaque_ke::ciphersuite::CipherSuite;
use opaque_ke::{
    ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialResponse, RegistrationResponse,
};
use rand::rngs::OsRng;
use wasm_bindgen::prelude::*;
use zeroize::{Zeroize, Zeroizing};

struct CloudCipherSuite;

impl CipherSuite for CloudCipherSuite {
    type OprfCs = opaque_ke::Ristretto255;
    type KeyExchange = opaque_ke::TripleDh<opaque_ke::Ristretto255, sha2::Sha512>;
    type Ksf = argon2::Argon2<'static>;
}

fn cloud_ksf() -> argon2::Argon2<'static> {
    let params = argon2::Params::new(19 * 1024, 2, 1, None).expect("valid Argon2 parameters");
    argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
}

#[wasm_bindgen]
pub struct CloudRegistration {
    state: Option<ClientRegistration<CloudCipherSuite>>,
    password: Zeroizing<Vec<u8>>,
    request: Vec<u8>,
}

#[wasm_bindgen]
impl CloudRegistration {
    #[wasm_bindgen(constructor)]
    pub fn new(password: Vec<u8>) -> Result<CloudRegistration, JsError> {
        let password = Zeroizing::new(password);
        if password.is_empty() {
            return Err(JsError::new("Password must not be empty"));
        }
        let started = ClientRegistration::<CloudCipherSuite>::start(&mut OsRng, &password)
            .map_err(|_| JsError::new("Could not start password registration"))?;
        Ok(Self {
            state: Some(started.state),
            password,
            request: started.message.serialize().to_vec(),
        })
    }

    pub fn request(&self) -> Vec<u8> {
        self.request.clone()
    }

    pub fn finish(&mut self, response: &[u8]) -> Result<Vec<u8>, JsError> {
        let state = self
            .state
            .take()
            .ok_or_else(|| JsError::new("Password registration is already finished"))?;
        let password = std::mem::take(&mut self.password);
        let response = RegistrationResponse::deserialize(response)
            .map_err(|_| JsError::new("Invalid registration response"))?;
        let ksf = cloud_ksf();
        let mut finished = state
            .finish(
                &mut OsRng,
                &password,
                response,
                ClientRegistrationFinishParameters::new(Default::default(), Some(&ksf)),
            )
            .map_err(|_| JsError::new("Password registration failed"))?;
        let message = finished.message.serialize().to_vec();
        finished.export_key.zeroize();
        Ok(message)
    }
}

#[wasm_bindgen]
pub struct CloudLogin {
    state: Option<ClientLogin<CloudCipherSuite>>,
    password: Zeroizing<Vec<u8>>,
    request: Vec<u8>,
}

#[wasm_bindgen]
impl CloudLogin {
    #[wasm_bindgen(constructor)]
    pub fn new(password: Vec<u8>) -> Result<CloudLogin, JsError> {
        let password = Zeroizing::new(password);
        if password.is_empty() {
            return Err(JsError::new("Password must not be empty"));
        }
        let started = ClientLogin::<CloudCipherSuite>::start(&mut OsRng, &password)
            .map_err(|_| JsError::new("Could not start password login"))?;
        Ok(Self {
            state: Some(started.state),
            password,
            request: started.message.serialize().to_vec(),
        })
    }

    pub fn request(&self) -> Vec<u8> {
        self.request.clone()
    }

    pub fn finish(&mut self, response: &[u8]) -> Result<Vec<u8>, JsError> {
        let state = self
            .state
            .take()
            .ok_or_else(|| JsError::new("Password login is already finished"))?;
        let password = std::mem::take(&mut self.password);
        let response = CredentialResponse::deserialize(response)
            .map_err(|_| JsError::new("Invalid login response"))?;
        let ksf = cloud_ksf();
        let mut finished = state
            .finish(
                &mut OsRng,
                &password,
                response,
                ClientLoginFinishParameters::new(None, Default::default(), Some(&ksf)),
            )
            .map_err(|_| JsError::new("Password login failed"))?;
        let message = finished.message.serialize().to_vec();
        finished.session_key.zeroize();
        finished.export_key.zeroize();
        Ok(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opaque_ke::{
        CredentialFinalization, CredentialRequest, RegistrationRequest, RegistrationUpload,
        ServerLogin, ServerLoginParameters, ServerRegistration, ServerSetup,
    };

    #[test]
    fn client_interoperates_with_server_and_rejects_wrong_password() {
        let setup = ServerSetup::<CloudCipherSuite>::new(&mut OsRng);
        let password = b"password for test".to_vec();
        let identity = b"person@example.test";
        let mut registration = CloudRegistration::new(password.clone()).unwrap();
        let response = ServerRegistration::<CloudCipherSuite>::start(
            &setup,
            RegistrationRequest::deserialize(&registration.request()).unwrap(),
            identity,
        )
        .unwrap();
        let upload = registration.finish(&response.message.serialize()).unwrap();
        assert!(registration.state.is_none());
        assert!(registration.password.is_empty());
        let password_file = ServerRegistration::<CloudCipherSuite>::finish(
            RegistrationUpload::deserialize(&upload).unwrap(),
        );

        let mut login = CloudLogin::new(password.clone()).unwrap();
        let server = ServerLogin::<CloudCipherSuite>::start(
            &mut OsRng,
            &setup,
            Some(password_file.clone()),
            CredentialRequest::deserialize(&login.request()).unwrap(),
            identity,
            ServerLoginParameters::default(),
        )
        .unwrap();
        let finalization = login.finish(&server.message.serialize()).unwrap();
        assert!(login.state.is_none());
        assert!(login.password.is_empty());
        server
            .state
            .finish(
                CredentialFinalization::deserialize(&finalization).unwrap(),
                ServerLoginParameters::default(),
            )
            .unwrap();

        let wrong = ClientLogin::<CloudCipherSuite>::start(&mut OsRng, b"wrong password").unwrap();
        let server = ServerLogin::<CloudCipherSuite>::start(
            &mut OsRng,
            &setup,
            Some(password_file),
            wrong.message,
            identity,
            ServerLoginParameters::default(),
        )
        .unwrap();
        assert!(
            wrong
                .state
                .finish(
                    &mut OsRng,
                    b"wrong password",
                    server.message,
                    ClientLoginFinishParameters::default(),
                )
                .is_err()
        );
    }
}
