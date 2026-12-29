use crate::network_probe::normalize_tcp_host;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

const SERVERDATA_AUTH: i32 = 3;
const SERVERDATA_AUTH_RESPONSE: i32 = 2;
const SERVERDATA_EXECCOMMAND: i32 = 2;
const MAX_RCON_PACKET: usize = 65_536;

fn encode_rcon_packet(req_id: i32, pkt_type: i32, body: &str) -> Vec<u8> {
    let body_bytes = body.as_bytes();
    let len = (4 + 4 + body_bytes.len() + 2) as i32;
    let mut buf = Vec::with_capacity(4 + len as usize);
    buf.extend_from_slice(&len.to_le_bytes());
    buf.extend_from_slice(&req_id.to_le_bytes());
    buf.extend_from_slice(&pkt_type.to_le_bytes());
    buf.extend_from_slice(body_bytes);
    buf.extend_from_slice(&[0u8, 0u8]);
    buf
}

async fn read_rcon_packet(stream: &mut TcpStream) -> anyhow::Result<(i32, i32, String)> {
    let mut len_buf = [0u8; 4];
    stream.read_exact(&mut len_buf).await?;
    let pkt_len = i32::from_le_bytes(len_buf) as usize;
    if !(10..=MAX_RCON_PACKET).contains(&pkt_len) {
        anyhow::bail!("無效的 RCON 封包長度: {pkt_len}");
    }
    let mut body_buf = vec![0u8; pkt_len];
    stream.read_exact(&mut body_buf).await?;
    let req_id = i32::from_le_bytes([body_buf[0], body_buf[1], body_buf[2], body_buf[3]]);
    let pkt_type = i32::from_le_bytes([body_buf[4], body_buf[5], body_buf[6], body_buf[7]]);
    let payload_end = pkt_len.saturating_sub(2);
    let body = String::from_utf8_lossy(&body_buf[8..payload_end]).to_string();
    Ok((req_id, pkt_type, body))
}

pub async fn send_rcon_command(
    host: &str,
    port: u16,
    password: &str,
    command: &str,
    timeout_ms: u64,
) -> anyhow::Result<String> {
    let norm = normalize_tcp_host(host);
    let addr = if norm.contains(':') {
        format!("[{norm}]:{port}")
    } else {
        format!("{norm}:{port}")
    };
    let dur = Duration::from_millis(timeout_ms);
    tokio::time::timeout(dur, async {
        let mut stream = TcpStream::connect(&addr)
            .await
            .map_err(|e| anyhow::anyhow!("RCON 連線失敗: {e}"))?;
        let auth_pkt = encode_rcon_packet(1, SERVERDATA_AUTH, password);
        stream.write_all(&auth_pkt).await?;

        loop {
            let (req_id, pkt_type, _) = read_rcon_packet(&mut stream).await?;
            if pkt_type == SERVERDATA_AUTH_RESPONSE {
                if req_id == -1 {
                    anyhow::bail!("RCON 驗證失敗，請檢查密碼設定");
                }
                break;
            }
        }

        let cmd_pkt = encode_rcon_packet(2, SERVERDATA_EXECCOMMAND, command);
        stream.write_all(&cmd_pkt).await?;
        loop {
            let (req_id, _, body) = read_rcon_packet(&mut stream).await?;
            if req_id == 2 {
                return Ok(body);
            }
        }
    })
    .await
    .map_err(|_| anyhow::anyhow!("RCON 連線逾時"))?
}
