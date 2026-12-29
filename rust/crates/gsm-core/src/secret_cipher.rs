use crate::path_utils::{ENCRYPTED_SECRET_PREFIX, LEGACY_ENCRYPTED_SECRET_PREFIX};

pub trait SecretCipher: Send + Sync {
    fn encrypt(&self, plain: &str) -> anyhow::Result<String>;
    fn decrypt(&self, stored: &str) -> anyhow::Result<String>;
}

/// Pass-through cipher used in tests or non-Windows environments.
pub struct PlainSecretCipher;

impl SecretCipher for PlainSecretCipher {
    fn encrypt(&self, plain: &str) -> anyhow::Result<String> {
        Ok(plain.to_string())
    }

    fn decrypt(&self, stored: &str) -> anyhow::Result<String> {
        if stored.starts_with(LEGACY_ENCRYPTED_SECRET_PREFIX)
            || stored.starts_with(ENCRYPTED_SECRET_PREFIX)
        {
            anyhow::bail!("encrypted secret cannot be decrypted by PlainSecretCipher");
        }
        Ok(stored.to_string())
    }
}

/// Native Windows DPAPI cipher (CryptProtectData / CryptUnprotectData).
/// Works identically for Desktop, Agent, and Headless without requiring Electron.
pub struct WindowsDpapiCipher;

#[cfg(windows)]
impl SecretCipher for WindowsDpapiCipher {
    fn encrypt(&self, plain: &str) -> anyhow::Result<String> {
        use base64::Engine;
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        if plain.is_empty() {
            return Ok(String::new());
        }
        let mut input = plain.as_bytes().to_vec();
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: input.len() as u32,
            pbData: input.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: null_mut(),
        };
        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                null(),
                null(),
                null_mut(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            anyhow::bail!("CryptProtectData failed");
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        let b64 = base64::engine::general_purpose::STANDARD.encode(slice);
        unsafe {
            LocalFree(out_blob.pbData as _);
        }
        Ok(format!("{ENCRYPTED_SECRET_PREFIX}{b64}"))
    }

    fn decrypt(&self, stored: &str) -> anyhow::Result<String> {
        use base64::Engine;
        use std::ptr::{null, null_mut};
        use windows_sys::Win32::Foundation::LocalFree;
        use windows_sys::Win32::Security::Cryptography::{
            CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        if stored.starts_with(LEGACY_ENCRYPTED_SECRET_PREFIX) {
            anyhow::bail!("legacy Electron enc:dpapi: secret cannot be decrypted natively");
        }
        let Some(b64) = stored.strip_prefix(ENCRYPTED_SECRET_PREFIX) else {
            return Ok(stored.to_string());
        };
        let mut cipher_bytes = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|e| anyhow::anyhow!("invalid DPAPI base64: {e}"))?;
        let in_blob = CRYPT_INTEGER_BLOB {
            cbData: cipher_bytes.len() as u32,
            pbData: cipher_bytes.as_mut_ptr(),
        };
        let mut out_blob = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                null_mut(),
                null(),
                null_mut(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 {
            anyhow::bail!("CryptUnprotectData failed");
        }
        let slice = unsafe { std::slice::from_raw_parts(out_blob.pbData, out_blob.cbData as usize) };
        let plain = String::from_utf8(slice.to_vec())
            .map_err(|e| anyhow::anyhow!("DPAPI decrypted bytes are not UTF-8: {e}"))?;
        unsafe {
            LocalFree(out_blob.pbData as _);
        }
        Ok(plain)
    }
}

#[cfg(not(windows))]
impl SecretCipher for WindowsDpapiCipher {
    fn encrypt(&self, plain: &str) -> anyhow::Result<String> {
        Ok(plain.to_string())
    }

    fn decrypt(&self, stored: &str) -> anyhow::Result<String> {
        PlainSecretCipher.decrypt(stored)
    }
}
