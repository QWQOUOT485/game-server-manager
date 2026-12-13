import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultAdapters } from '@gsm/adapters';
import { AgentServer } from '@gsm/agent-protocol';
import {
  ensureAgentPairingKey,
  loadGlobalConfig,
  registerCrashGuard,
  Scheduler,
  ServerManager,
  SmartOpsGuard,
} from '@gsm/core';
import { DiscordBotService } from '@gsm/discord-bot';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = process.env.GSM_ROOT_DIR || path.resolve(__dirname, '../../..');

const config = loadGlobalConfig(rootDir);
config.agentPairingKey = ensureAgentPairingKey(rootDir, false);
registerCrashGuard({ logDir: config.crashLogsDir, exitOnFatal: true });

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
    crashLogsDir: config.crashLogsDir,
  });
  await agentServer.start();
  console.log(
    `[Headless] Agent 控制協定已啟動: ${config.agentHost}:${config.agentPort} (配對金鑰: ${config.agentPairingKey})`
  );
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
  console.log(`\n[Headless] 收到 ${signal}，正在安全停止服務...`);
  smartOpsGuard.stop();
  scheduler.stop();
  manager.stopMonitoring();
  if (discordBot) await discordBot.stop();
  if (agentServer) await agentServer.stop();
  if (manager.hasRunningManagedServers()) {
    console.log('[Headless] 偵測到有運行中的託管伺服器，正在執行安全存檔與關服...');
    await manager.shutdownAllManaged(10);
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
