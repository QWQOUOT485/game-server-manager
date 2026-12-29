use rcgen::{CertificateParams, DistinguishedName, DnType, KeyPair, SanType};
use sha2::{Digest, Sha256};
use std::fs;
use std::net::IpAddr;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct TlsCertMaterial {
    pub cert_pem: String,
    pub key_pem: String,
    pub fingerprint_256: String,
    pub cert_path: PathBuf,
    pub key_path: PathBuf,
}

pub fn ensure_rustls_ring_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

pub fn compute_der_fingerprint256(der: &[u8]) -> String {
    let digest = Sha256::digest(der);
    digest
        .iter()
        .map(|b| format!("{b:02X}"))
        .collect::<Vec<_>>()
        .join(":")
}

pub fn compute_pem_fingerprint256(cert_pem: &str) -> anyhow::Result<String> {
    let mut cursor = std::io::Cursor::new(cert_pem.as_bytes());
    let mut certs = rustls_pem_extract_certs(&mut cursor)?;
    let first = certs
        .drain(..)
        .next()
        .ok_or_else(|| anyhow::anyhow!("No certificate found in PEM"))?;
    Ok(compute_der_fingerprint256(&first))
}

/// Minimal dependency-free PEM CERTIFICATE decoder.
pub fn rustls_pem_extract_certs(reader: &mut dyn std::io::BufRead) -> anyhow::Result<Vec<Vec<u8>>> {
    let mut text = String::new();
    reader.read_to_string(&mut text)?;
    let mut out = Vec::new();
    let mut inside = false;
    let mut b64 = String::new();
    for line in text.lines() {
        let t = line.trim();
        if t == "-----BEGIN CERTIFICATE-----" {
            inside = true;
            b64.clear();
        } else if t == "-----END CERTIFICATE-----" {
            if inside {
                let der = decode_base64_simple(&b64)?;
                out.push(der);
                inside = false;
            }
        } else if inside {
            b64.push_str(t);
        }
    }
    Ok(out)
}

fn decode_base64_simple(input: &str) -> anyhow::Result<Vec<u8>> {
    fn val(c: u8) -> Option<u8> {
        match c {
            b'A'..=b'Z' => Some(c - b'A'),
            b'a'..=b'z' => Some(c - b'a' + 26),
            b'0'..=b'9' => Some(c - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }
    let clean: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    let mut out = Vec::with_capacity((clean.len() * 3) / 4);
    let mut i = 0;
    while i < clean.len() {
        let b0 = val(clean[i]).ok_or_else(|| anyhow::anyhow!("invalid base64"))?;
        let b1 = clean.get(i + 1).copied().and_then(val).unwrap_or(0);
        let b2_raw = clean.get(i + 2).copied().unwrap_or(b'=');
        let b3_raw = clean.get(i + 3).copied().unwrap_or(b'=');
        out.push((b0 << 2) | (b1 >> 4));
        if b2_raw != b'=' {
            let b2 = val(b2_raw).ok_or_else(|| anyhow::anyhow!("invalid base64"))?;
            out.push((b1 << 4) | (b2 >> 2));
            if b3_raw != b'=' {
                let b3 = val(b3_raw).ok_or_else(|| anyhow::anyhow!("invalid base64"))?;
                out.push((b2 << 6) | b3);
            }
        }
        i += 4;
    }
    Ok(out)
}

pub fn generate_self_signed_cert(common_name: &str) -> anyhow::Result<(String, String, String)> {
    let key_pair = KeyPair::generate_for(&rcgen::PKCS_ECDSA_P256_SHA256)?;
    let hostname = gsm_adapters::get_local_hostname();
    let mut sans = vec![
        SanType::DnsName("localhost".try_into()?),
        SanType::IpAddress(IpAddr::from([127, 0, 0, 1])),
    ];
    let safe_host: String = hostname
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        .collect();
    if !safe_host.is_empty() && safe_host.to_ascii_lowercase() != "localhost" {
        if let Ok(dns) = safe_host.try_into() {
            sans.push(SanType::DnsName(dns));
        }
    }
    for ip_str in gsm_adapters::get_local_ipv4_addresses() {
        if let Ok(ip) = ip_str.parse::<IpAddr>() {
            sans.push(SanType::IpAddress(ip));
        }
    }

    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, common_name);
    params.distinguished_name = dn;
    params.subject_alt_names = sans;

    let cert = params.self_signed(&key_pair)?;
    let fp = compute_der_fingerprint256(cert.der());
    Ok((cert.pem(), key_pair.serialize_pem(), fp))
}

pub fn ensure_self_signed_tls_cert(data_dir: &Path) -> anyhow::Result<TlsCertMaterial> {
    let cert_path = data_dir.join("agent-tls.crt");
    let key_path = data_dir.join("agent-tls.key");
    if cert_path.is_file() && key_path.is_file() {
        if let (Ok(cert_pem), Ok(key_pem)) =
            (fs::read_to_string(&cert_path), fs::read_to_string(&key_path))
        {
            if let Ok(fp) = compute_pem_fingerprint256(&cert_pem) {
                if key_pem.contains("PRIVATE KEY") {
                    return Ok(TlsCertMaterial {
                        cert_pem,
                        key_pem,
                        fingerprint_256: fp,
                        cert_path,
                        key_path,
                    });
                }
            }
        }
    }
    fs::create_dir_all(data_dir)?;
    let cn = format!("GSM-{}", gsm_adapters::get_local_hostname());
    let (cert_pem, key_pem, fp) = generate_self_signed_cert(&cn)?;
    fs::write(&cert_path, &cert_pem)?;
    fs::write(&key_path, &key_pem)?;
    Ok(TlsCertMaterial {
        cert_pem,
        key_pem,
        fingerprint_256: fp,
        cert_path,
        key_path,
    })
}
