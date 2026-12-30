use crate::network_probe::normalize_tcp_host;
use gsm_core::{is_valid_port, PlayerInfo, ProbeResult};
use regex::Regex;
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

static MC_FORMAT_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)§[0-9a-fk-or]").expect("regex"));

fn encode_varint(mut value: u32, out: &mut Vec<u8>) {
    loop {
        let mut temp = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            temp |= 0x80;
        }
        out.push(temp);
        if value == 0 {
            break;
        }
    }
}

fn decode_varint(buf: &[u8], offset: usize) -> Option<(u32, usize)> {
    let mut num_read = 0usize;
    let mut result = 0u32;
    loop {
        let b = *buf.get(offset + num_read)?;
        result |= ((b & 0x7f) as u32) << (7 * num_read);
        num_read += 1;
        if num_read > 5 {
            return None;
        }
        if (b & 0x80) == 0 {
            return Some((result, num_read));
        }
    }
}

fn pack_packet(packet_id: u32, payload: &[u8]) -> Vec<u8> {
    let mut body = Vec::with_capacity(payload.len() + 5);
    encode_varint(packet_id, &mut body);
    body.extend_from_slice(payload);
    let mut full = Vec::with_capacity(body.len() + 5);
    encode_varint(body.len() as u32, &mut full);
    full.extend_from_slice(&body);
    full
}

fn extract_motd_raw(desc: &serde_json::Value, out: &mut String) {
    match desc {
        serde_json::Value::String(s) => out.push_str(s),
        serde_json::Value::Array(arr) => {
            for item in arr {
                extract_motd_raw(item, out);
            }
        }
        serde_json::Value::Object(map) => {
            if let Some(t) = map.get("text").and_then(|v| v.as_str()) {
                out.push_str(t);
            }
            if let Some(extra) = map.get("extra").and_then(|v| v.as_array()) {
                for item in extra {
                    extract_motd_raw(item, out);
                }
            }
        }
        _ => {}
    }
}

fn extract_motd(desc: &serde_json::Value) -> String {
    let mut out = String::new();
    extract_motd_raw(desc, &mut out);
    MC_FORMAT_RE.replace_all(&out, "").trim().to_string()
}

pub async fn ping_minecraft_server(
    host: &str,
    port: u16,
    timeout_ms: u64,
    allow_tcp_fallback: bool,
) -> ProbeResult {
    if !is_valid_port(port) {
        return ProbeResult {
            reachable: false,
            error: Some("invalid_port".to_string()),
            ..Default::default()
        };
    }
    let target = normalize_tcp_host(host);
    let addr = if target.contains(':') {
        format!("[{target}]:{port}")
    } else {
        format!("{target}:{port}")
    };
    let start = Instant::now();
    let timeout = Duration::from_millis(timeout_ms);

    let Ok(Ok(mut stream)) = tokio::time::timeout(timeout, TcpStream::connect(&addr)).await else {
        return ProbeResult {
            reachable: false,
            error: Some("timeout".to_string()),
            ..Default::default()
        };
    };
    let tcp_rtt = start.elapsed().as_millis().max(1) as u64;

    let fallback = |err: Option<&str>| {
        if allow_tcp_fallback {
            ProbeResult {
                reachable: true,
                latency_ms: Some(tcp_rtt),
                resolved_port: Some(port),
                player_count_known: Some(false),
                ..Default::default()
            }
        } else {
            ProbeResult {
                reachable: false,
                error: err.map(str::to_string),
                ..Default::default()
            }
        }
    };

    let mut hs = Vec::new();
    encode_varint(767, &mut hs); // 1.21.1 protocol
    encode_varint(target.len() as u32, &mut hs);
    hs.extend_from_slice(target.as_bytes());
    hs.extend_from_slice(&port.to_be_bytes());
    encode_varint(1, &mut hs); // status state

    let mut req = pack_packet(0x00, &hs);
    req.extend_from_slice(&pack_packet(0x00, &[]));
    if tokio::time::timeout(timeout, stream.write_all(&req))
        .await
        .ok()
        .and_then(|r| r.ok())
        .is_none()
    {
        return fallback(Some("write_failed"));
    }

    const MAX_SLP: usize = 2 * 1024 * 1024;
    let mut recv = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let slp_deadline = Instant::now() + timeout;

    loop {
        let rem = slp_deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            return fallback(Some("timeout"));
        }
        let read_res = tokio::time::timeout(rem, stream.read(&mut chunk)).await;
        let Ok(Ok(n)) = read_res else {
            return fallback(Some("timeout"));
        };
        if n == 0 {
            return fallback(Some("closed"));
        }
        recv.extend_from_slice(&chunk[..n]);
        if recv.len() > MAX_SLP {
            return fallback(Some("packet_too_large"));
        }
        let Some((pkt_len, pkt_hdr)) = decode_varint(&recv, 0) else {
            continue;
        };
        if pkt_len == 0 || (pkt_len as usize) > MAX_SLP {
            return fallback(Some("invalid_packet_len"));
        }
        let total_needed = pkt_hdr + pkt_len as usize;
        if recv.len() < total_needed {
            continue;
        }
        let Some((pkt_id, id_len)) = decode_varint(&recv, pkt_hdr) else {
            return fallback(Some("invalid_packet_id"));
        };
        if pkt_id != 0x00 {
            return fallback(Some("unexpected_packet_id"));
        }
        let cursor = pkt_hdr + id_len;
        let Some((json_len, json_hdr)) = decode_varint(&recv, cursor) else {
            continue;
        };
        let j_start = cursor + json_hdr;
        let j_end = j_start + json_len as usize;
        if j_end > recv.len() {
            continue;
        }
        let Ok(json_str) = std::str::from_utf8(&recv[j_start..j_end]) else {
            return fallback(Some("invalid_utf8"));
        };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(json_str) else {
            return fallback(Some("invalid_json"));
        };

        let version = parsed
            .get("version")
            .and_then(|v| v.get("name"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let motd = parsed.get("description").map(extract_motd);
        let players_obj = parsed.get("players");
        let players: Vec<PlayerInfo> = players_obj
            .and_then(|p| p.get("sample"))
            .and_then(|s| s.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|item| {
                        let name = item.get("name")?.as_str()?;
                        if name.is_empty() {
                            return None;
                        }
                        Some(PlayerInfo {
                            name: name.to_string(),
                            id: item.get("id").and_then(|v| v.as_str()).map(str::to_string),
                            level: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let online = players_obj
            .and_then(|p| p.get("online"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize)
            .unwrap_or(players.len());
        let max_players = players_obj
            .and_then(|p| p.get("max"))
            .and_then(|v| v.as_u64())
            .map(|n| n as usize);

        return ProbeResult {
            reachable: true,
            version,
            motd,
            players: Some(players),
            player_count: Some(online),
            max_players,
            latency_ms: Some(start.elapsed().as_millis().max(1) as u64),
            resolved_port: Some(port),
            player_count_known: Some(true),
            error: None,
        };
    }
}

#[cfg(test)]
mod tests {
    use super::extract_motd;
    use serde_json::json;

    #[test]
    fn extract_motd_supports_string_object_and_array() {
        assert_eq!(extract_motd(&json!("§aHello §lWorld")), "Hello World");
        assert_eq!(
            extract_motd(&json!({
                "text": "§bGSM ",
                "extra": [{ "text": "§fServer" }]
            })),
            "GSM Server"
        );
        assert_eq!(
            extract_motd(&json!([
                "§aWelcome ",
                { "text": "§lTo ", "extra": [{ "text": "§eGSM" }] }
            ])),
            "Welcome To GSM"
        );
    }
}
