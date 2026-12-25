import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadGlobalConfig } from '@gsm/core';
import type { DiscordBotRuntimeInfo } from '@gsm/discord-bot';
import { AgentDiscordStandbyController } from '../apps/agent/src/discordStandby.js';

function createMockBotHarness() {
  let status: DiscordBotRuntimeInfo | null = null;
  let startCount = 0;
  let stopCount = 0;

  const controllerRef: { current: AgentDiscordStandbyController | null } = { current: null };

  const startBot = vi.fn(async () => {
    startCount += 1;
    status = { running: true, tag: 'AgentBot#1234' };
    controllerRef.current?.notifyBotStatusChange();
    return status;
  });

  const stopBot = vi.fn(async () => {
    stopCount += 1;
    status = null;
    controllerRef.current?.notifyBotStatusChange();
  });

  const controller = new AgentDiscordStandbyController({
    delayMs: 15_000,
    startBot,
    stopBot,
    getBotStatus: () => status,
  });
  controllerRef.current = controller;

  return {
    controller,
    startBot,
    stopBot,
    getCounts: () => ({ startCount, stopCount }),
  };
}

describe('Agent Discord Bot & Standby Failover', () => {
  const prevStandbyEnv = process.env.AGENT_DISCORD_STANDBY;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    if (prevStandbyEnv === undefined) {
      delete process.env.AGENT_DISCORD_STANDBY;
    } else {
      process.env.AGENT_DISCORD_STANDBY = prevStandbyEnv;
    }
  });

  it('defaults agentDiscordStandby to true and respects AGENT_DISCORD_STANDBY=false', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-agent-cfg-'));
    try {
      delete process.env.AGENT_DISCORD_STANDBY;
      expect(loadGlobalConfig(tmpRoot).agentDiscordStandby).toBe(true);

      fs.writeFileSync(path.join(tmpRoot, '.env'), 'AGENT_DISCORD_STANDBY=false\n', 'utf-8');
      expect(loadGlobalConfig(tmpRoot).agentDiscordStandby).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('never starts bot when disabled or token is missing', async () => {
    const { controller, startBot } = createMockBotHarness();

    const s1 = await controller.sync({
      enabled: false,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
      immediate: true,
    });
    expect(s1.mode).toBe('disabled');
    expect(startBot).not.toHaveBeenCalled();

    const s2 = await controller.sync({
      enabled: true,
      hasToken: false,
      standbyEnabled: false,
      connectedClients: 0,
      immediate: true,
    });
    expect(s2.mode).toBe('disabled');
    expect(startBot).not.toHaveBeenCalled();
  });

  it('starts immediately in Always-On mode even when Master is connected', async () => {
    const { controller, startBot } = createMockBotHarness();

    const s = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: false,
      connectedClients: 2,
    });
    expect(s.mode).toBe('online');
    expect(s.running).toBe(true);
    expect(s.tag).toBe('AgentBot#1234');
    expect(startBot).toHaveBeenCalledTimes(1);
  });

  it('stays in standby when Master is connected and stops active bot on Master connect', async () => {
    const { controller, startBot, stopBot } = createMockBotHarness();

    const standbyState = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 1,
    });
    expect(standbyState.mode).toBe('standby');
    expect(standbyState.standby).toBe(true);
    expect(startBot).not.toHaveBeenCalled();

    // Start immediately while Master is absent
    const onlineState = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
      immediate: true,
    });
    expect(onlineState.mode).toBe('online');
    expect(startBot).toHaveBeenCalledTimes(1);

    // Master reconnects -> Agent yields immediately
    const yieldedState = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 1,
    });
    expect(yieldedState.mode).toBe('standby');
    expect(stopBot).toHaveBeenCalledTimes(1);
  });

  it('waits 15s grace period on disconnect, cancels if Master reconnects, and takes over if still disconnected', async () => {
    const { controller, startBot } = createMockBotHarness();

    // Master disconnects -> countdown
    const countdown = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
    });
    expect(countdown.mode).toBe('countdown');
    expect(countdown.standby).toBe(true);
    expect(countdown.takeoverAtMs).toBeTypeOf('number');
    expect(startBot).not.toHaveBeenCalled();

    // Master reconnects before 15s -> countdown cancelled
    await vi.advanceTimersByTimeAsync(10_000);
    const backToStandby = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 1,
    });
    expect(backToStandby.mode).toBe('standby');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(startBot).not.toHaveBeenCalled();

    // Master disconnects again -> full 15s elapses -> Agent takes over
    await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    // Allow queued promise microtask to settle
    await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
    });
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(controller.getState().mode).toBe('online');
  });

  it('handles forceRestart + immediate and stopAll cleanly', async () => {
    const { controller, startBot, stopBot } = createMockBotHarness();

    await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
      immediate: true,
    });
    expect(startBot).toHaveBeenCalledTimes(1);

    // Save settings with forceRestart + immediate while no Master connected
    const restarted = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
      forceRestart: true,
      immediate: true,
    });
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(2);
    expect(restarted.mode).toBe('online');

    // Save settings while Master is connected -> stays in standby after stopping old bot
    const savedWhileMaster = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 1,
      forceRestart: true,
      immediate: true,
    });
    expect(stopBot).toHaveBeenCalledTimes(2);
    expect(savedWhileMaster.mode).toBe('standby');

    // stopAll cancels pending timer and stops cleanly
    await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: true,
      connectedClients: 0,
    });
    expect(controller.getState().mode).toBe('countdown');
    const stopped = await controller.stopAll();
    expect(stopped.mode).toBe('disabled');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(startBot).toHaveBeenCalledTimes(2);
  });

  it('calls stopBot when startBot returns an error without running', async () => {
    const startBot = vi.fn(async () => ({ running: false, error: 'invalid token' }));
    const stopBot = vi.fn(async () => {});
    const controller = new AgentDiscordStandbyController({
      delayMs: 15_000,
      startBot,
      stopBot,
      getBotStatus: () => ({ running: false, error: 'invalid token' }),
    });

    const st = await controller.sync({
      enabled: true,
      hasToken: true,
      standbyEnabled: false,
      connectedClients: 0,
      immediate: true,
    });
    expect(st.mode).toBe('error');
    expect(st.error).toBe('invalid token');
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(stopBot).toHaveBeenCalledTimes(1);
  });
});
