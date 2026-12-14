import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultAdapters } from '@gsm/adapters';
import { AgentServer } from '@gsm/agent-protocol';
import {
  DEFAULT_APP_LOG_KEEP,
  ensureAgentPairingKey,
  ensureNodeIdentity,
  initAppRuntimeLogger,
  isEncryptedSecretValue,
  loadGlobalConfig,
  registerCrashGuard,
  Scheduler,
  ServerManager,
  SmartOpsGuard,
} from '@gsm/core';
import { DiscordBotService } from '@gsm/discord-bot';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.GSM_ROOT_DIR || path.resolve(__dirname, '../../..');

let appVersion = '0.0.0';
for (const pkgPath of [
  path.resolve(__dirname, '../../..', 'package.json'),
  path.join(rootDir, 'package.json'),
]) {
  try {
    if (!fs.existsSync(pkgPath)) continue;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string };
    if (pkg.version) {
      appVersion = pkg.version;
      break;
    }
  } catch {
    // try next fallback path
  }
}

const nodeIdentity = ensureNodeIdentity(rootDir);
const config = loadGlobalConfig(rootDir);

const encryptedKeys: string[] = [];
if (isEncryptedSecretValue(config.agentPairingKey)) {
  encryptedKeys.push('AGENT_PAIRING_KEY');
  config.agentPairingKey = '';
  process.env.AGENT_PAIRING_KEY = '';
}
if (isEncryptedSecretValue(config.discordToken)) {
  encryptedKeys.push('DISCORD_TOKEN');
  config.discordToken = '';
  config.enableDiscordBot = false;
  process.env.DISCORD_TOKEN = '';
}
if (isEncryptedSecretValue(config.githubUpdateToken)) {
  encryptedKeys.push('GITHUB_UPDATE_TOKEN');
  config.githubUpdateToken = '';
  process.env.GITHUB_UPDATE_TOKEN = '';
}
for (const [k, v] of Object.entries(process.env)) {
  if (k.startsWith('SECRET_') && v && isEncryptedSecretValue(v)) {
    encryptedKeys.push(k);
    process.env[k] = '';
  }
}
if (encryptedKeys.length > 0) {
  console.error(
    `[Headless] Encrypted DPAPI values detected (${encryptedKeys.join(', ')}). Headless CLI cannot decrypt Electron safeStorage ciphertext; please supply plaintext values via environment variables or .env.`
  );
}
if (!config.agentPairingKey && !encryptedKeys.includes('AGENT_PAIRING_KEY')) {
  config.agentPairingKey = ensureAgentPairingKey(rootDir, false);
}
registerCrashGuard({ logDir: config.crashLogsDir, exitOnFatal: true });
const appLogsDir = path.join(rootDir, 'logs', 'app');
const appLogger = initAppRuntimeLogger({
  logDir: appLogsDir,
  prefix: 'gsm-headless',
  appVersion,
  maxFiles: DEFAULT_APP_LOG_KEEP,
});

const manager = new ServerManager(config);
for (const adapter of createDefaultAdapters()) {
  manager.registerAdapter(adapter);
}

const profiles = manager.loadAllProfiles();
console.log(`[Headless] 已載入 ${profiles.length} 個伺服器設定檔 (${config.profilesDir})`);

manager.startMonitoring();
const scheduler = new Scheduler(manager);
scheduler.start();
const smartOpsGuard = new SmartOpsGuard(manager);
smartOpsGuard.start();

let agentServer: AgentServer | null = null;
if (config.enableAgentServer) {
  agentServer = new AgentServer(manager, {
    host: config.agentHost,
    port: config.agentPort,
    pairingKey: config.agentPairingKey,
    role: 'agent',
    appVersion,
    rootDir,
    crashLogsDir: config.crashLogsDir,
    appLogsDir,
    activeAppLogPath: appLogger.getCurrentLogPath(),
    fingerprint: nodeIdentity.fingerprint,
    securityLock: config.agentSecurityLock,
    tlsEnabled: config.agentTlsEnabled,
    onProfilesChanged: () => scheduler.reloadProfiles(),
  });
  try {
    await agentServer.start();
    const maskedKey = config.agentPairingKey
      ? `${config.agentPairingKey.slice(0, 2)}**-****`
      : '(未設定)';
    console.log(
      `[Headless] Agent 控制協定已啟動: ${config.agentHost}:${config.agentPort} (配對金鑰: ${maskedKey}，完整金鑰請查閱 .env)`
    );
  } catch (err) {
    smartOpsGuard.stop();
    scheduler.stop();
    manager.stopMonitoring();
    console.error('[Headless] Agent 控制協定啟動失敗:', err);
    process.exit(1);
  }
}

let discordBot: DiscordBotService | null = null;
if (config.enableDiscordBot && config.discordToken) {
  discordBot = new DiscordBotService(manager, config);
  await discordBot.start();
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  let exitCode = 0;
  try {
    console.log(`\n[Headless] 收到 ${signal}，正在安全停止服務...`);
    smartOpsGuard.stop();
    scheduler.stop();
    manager.stopMonitoring();
    if (manager.hasRunningManagedServers()) {
      console.log('[Headless] 偵測到有運行中的託管伺服器，正在執行安全存檔與關服...');
      await manager.shutdownAllManaged(10);
    }
    if (discordBot) await discordBot.stop();
    if (agentServer) await agentServer.stop();
  } catch (err) {
    exitCode = 1;
    console.error('[Headless] 停止服務時發生錯誤:', err);
  } finally {
    process.exit(exitCode);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
