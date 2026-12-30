use gsm_core::{is_valid_port, strip_host_port, ProbeResult};
use std::time::{Duration, Instant};
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;

pub fn normalize_tcp_host(host: &str) -> String {
    let clean = strip_host_port(host);
    let lower = clean.to_ascii_lowercase();
    if clean.is_empty() || matches!(lower.as_str(), "0.0.0.0" | "*" | "::") {
        "127.0.0.1".to_string()
    } else {
        clean
    }
}

pub fn is_local_host(host: &str) -> bool {
    let clean = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    clean.is_empty()
        || matches!(
            clean.as_str(),
            "127.0.0.1" | "localhost" | "0.0.0.0" | "::1" | "::" | "*"
        )
}

/// Sleeps for `duration` unless `cancel` is triggered. Returns `true` if completed, `false` if cancelled.
pub async fn sleep_abortable(duration: Duration, cancel: &CancellationToken) -> bool {
    if cancel.is_cancelled() {
        return false;
    }
    if duration.is_zero() {
        return true;
    }
    tokio::select! {
        _ = tokio::time::sleep(duration) => true,
        _ = cancel.cancelled() => false,
    }
}

pub async fn probe_tcp_port(host: &str, port: u16, timeout_ms: u64) -> ProbeResult {
    if !is_valid_port(port) {
        return ProbeResult {
            reachable: false,
            error: Some("invalid_port".to_string()),
            ..Default::default()
        };
    }
    let norm = normalize_tcp_host(host);
    let addr = if norm.contains(':') {
        format!("[{norm}]:{port}")
    } else {
        format!("{norm}:{port}")
    };
    let start = Instant::now();
    match tokio::time::timeout(Duration::from_millis(timeout_ms), TcpStream::connect(&addr)).await {
        Ok(Ok(_stream)) => ProbeResult {
            reachable: true,
            latency_ms: Some(start.elapsed().as_millis().max(1) as u64),
            resolved_port: Some(port),
            ..Default::default()
        },
        _ => ProbeResult {
            reachable: false,
            ..Default::default()
        },
    }
}

/// Zero-subprocess UDP listener check using Win32 `GetExtendedUdpTable` on Windows.
#[cfg(windows)]
pub async fn probe_udp_port_local(port: u16) -> ProbeResult {
    if !is_valid_port(port) {
        return ProbeResult {
            reachable: false,
            error: Some("invalid_port".to_string()),
            ..Default::default()
        };
    }
    let found = tokio::task::spawn_blocking(move || check_win_udp_port(port))
        .await
        .unwrap_or(false);
    ProbeResult {
        reachable: found,
        ..Default::default()
    }
}

#[cfg(windows)]
fn check_win_udp_port(target_port: u16) -> bool {
    use windows_sys::Win32::Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR};
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        GetExtendedUdpTable, MIB_UDPTABLE, UDP_TABLE_BASIC,
    };
    use windows_sys::Win32::Networking::WinSock::{AF_INET, AF_INET6};

    fn check_family(af: u32, target_port: u16) -> bool {
        let mut size: u32 = 0;
        let ret = unsafe {
            GetExtendedUdpTable(std::ptr::null_mut(), &mut size, 0, af, UDP_TABLE_BASIC, 0)
        };
        if ret != ERROR_INSUFFICIENT_BUFFER && ret != NO_ERROR {
            return false;
        }
        if size == 0 {
            return false;
        }
        let word_count = ((size as usize).saturating_add(3)) / 4;
        let mut buf = vec![0u32; word_count];
        let mut buf_bytes = (buf.len() * std::mem::size_of::<u32>()) as u32;
        let ret2 = unsafe {
            GetExtendedUdpTable(
                buf.as_mut_ptr() as *mut _,
                &mut buf_bytes,
                0,
                af,
                UDP_TABLE_BASIC,
                0,
            )
        };
        if ret2 != NO_ERROR {
            return false;
        }
        let actual_len = (buf_bytes as usize).min(buf.len() * std::mem::size_of::<u32>());
        if af == AF_INET as u32 {
            if actual_len < std::mem::size_of::<u32>() {
                return false;
            }
            let table = buf.as_ptr() as *const MIB_UDPTABLE;
            let count = unsafe { (*table).dwNumEntries as usize };
            let rows_ptr = unsafe { (*table).table.as_ptr() };
            let base_ptr = buf.as_ptr() as *const u8;
            for i in 0..count {
                let offset = unsafe { (rows_ptr.add(i) as *const u8).offset_from(base_ptr) as usize };
                if offset + 8 > actual_len {
                    break;
                }
                let local_port_net = unsafe { (*rows_ptr.add(i)).dwLocalPort };
                let port = u16::from_be(local_port_net as u16);
                if port == target_port {
                    return true;
                }
            }
        } else {
            // MIB_UDP6TABLE starts with u32 dwNumEntries, followed by rows of:
            // [16 bytes ucLocalAddr][4 bytes dwLocalScopeId][4 bytes dwLocalPort] = 24 bytes
            let bytes = unsafe { std::slice::from_raw_parts(buf.as_ptr() as *const u8, actual_len) };
            if bytes.len() < 4 {
                return false;
            }
            let count = u32::from_ne_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
            let row_size = 24usize;
            for i in 0..count {
                let base = 4 + i * row_size;
                if base + row_size > bytes.len() {
                    break;
                }
                let port_net = u32::from_ne_bytes([
                    bytes[base + 20],
                    bytes[base + 21],
                    bytes[base + 22],
                    bytes[base + 23],
                ]);
                let port = u16::from_be(port_net as u16);
                if port == target_port {
                    return true;
                }
            }
        }
        false
    }

    check_family(AF_INET as u32, target_port) || check_family(AF_INET6 as u32, target_port)
}

#[cfg(not(windows))]
pub async fn probe_udp_port_local(port: u16) -> ProbeResult {
    if !is_valid_port(port) {
        return ProbeResult {
            reachable: false,
            error: Some("invalid_port".to_string()),
            ..Default::default()
        };
    }
    ProbeResult {
        reachable: false,
        error: Some("unsupported_platform".to_string()),
        ..Default::default()
    }
}
