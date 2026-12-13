import net from 'node:net';

const SERVERDATA_AUTH = 3;
const SERVERDATA_AUTH_RESPONSE = 2;
const SERVERDATA_EXECCOMMAND = 2;

function encodeRconPacket(requestId: number, type: number, body: string): Buffer {
  const bodyBuf = Buffer.from(body, 'utf-8');
  const length = 4 + 4 + bodyBuf.length + 2;
  const buf = Buffer.alloc(4 + length);
  buf.writeInt32LE(length, 0);
  buf.writeInt32LE(requestId, 4);
  buf.writeInt32LE(type, 8);
  bodyBuf.copy(buf, 12);
  buf.writeUInt16LE(0, 12 + bodyBuf.length);
  return buf;
}

/**
 * 單次 Source RCON 指令執行（用於伺服器非由本 App 啟動時的備援控制）
 */
export function sendRconCommand(
  host: string,
  port: number,
  password: string,
  command: string,
  timeoutMs = 5000
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let recvBuffer: Buffer = Buffer.alloc(0);
    let authenticated = false;
    let settled = false;

    const done = (err: Error | null, output = '') => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(output);
    };

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => done(new Error('RCON 連線逾時')));
    socket.on('error', (err) => done(new Error(`RCON 連線失敗: ${err.message}`)));
    socket.on('end', () => done(new Error('RCON 連線已由遠端關閉')));
    socket.on('close', () => done(new Error('RCON 連線已中斷')));

    socket.on('connect', () => {
      socket.write(encodeRconPacket(1, SERVERDATA_AUTH, password));
    });

    const MAX_RCON_PACKET = 65_536;
    const MAX_RCON_BUFFER = 256 * 1024;
    socket.on('data', (chunk: Buffer) => {
      recvBuffer = Buffer.concat([recvBuffer, chunk]);
      if (recvBuffer.length > MAX_RCON_BUFFER) {
        done(new Error('RCON 回應封包過大'));
        return;
      }
      while (recvBuffer.length >= 4) {
        const packetLen = recvBuffer.readInt32LE(0);
        if (packetLen < 10 || packetLen > MAX_RCON_PACKET) {
          done(new Error(`無效的 RCON 封包長度: ${packetLen}`));
          return;
        }
        if (recvBuffer.length < 4 + packetLen) break;

        const reqId = recvBuffer.readInt32LE(4);
        const type = recvBuffer.readInt32LE(8);
        const body = recvBuffer.subarray(12, 4 + packetLen - 2).toString('utf-8');
        recvBuffer = recvBuffer.subarray(4 + packetLen);

        if (!authenticated) {
          if (type === SERVERDATA_AUTH_RESPONSE) {
            if (reqId === -1) {
              done(new Error('RCON 驗證失敗，請檢查密碼設定'));
              return;
            }
            authenticated = true;
            socket.write(encodeRconPacket(2, SERVERDATA_EXECCOMMAND, command));
          }
        } else if (reqId === 2) {
          done(null, body);
          return;
        }
      }
    });
  });
}
