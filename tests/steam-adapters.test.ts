import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildSteamCmdArgs, detectSteamCmd, loadGlobalConfig, validateProfile } from '@gsm/core';
import { createDefaultAdapters, MinecraftAdapter } from '@gsm/adapters';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 6 Steam game adapters & SteamCMD', () => {
  it('registers all 8 adapters and validates all example profiles', () => {
    const adapters = createDefaultAdapters();
    const kinds = adapters.map((a) => a.kind);
    expect(kinds).toEqual(
      expect.arrayContaining([
        'minecraft',
        'palworld',
        'terraria',
        'valheim',
        'satisfactory',
        '7dtd',
        'factorio',
        'generic',
      ])
    );

    const byKind = new Map(adapters.map((a) => [a.kind, a]));
    const fakeProfile = validateProfile({
      id: 'sample-tr',
      name: 'Terraria',
      adapter: 'terraria',
      launch: { workingDir: 'C:\\tr', executable: 'C:\\tr\\TerrariaServer.exe', args: [] },
      steamUpdate: { enabled: true, appId: '105600', branch: 'beta', backupBeforeUpdate: true },
    });
    expect(fakeProfile.network.port).toBe(7777);
    expect(fakeProfile.steamUpdate?.appId).toBe('105600');

    expect(byKind.get('terraria')!.parseConsoleLine(fakeProfile, 'Listening on port 7777').type).toBe('ready');
    expect(byKind.get('terraria')!.parseConsoleLine(fakeProfile, 'Alice has joined.')).toEqual({
      type: 'player_join',
      playerName: 'Alice',
    });
    expect(byKind.get('valheim')!.parseConsoleLine(fakeProfile, 'Game server connected').type).toBe('ready');
    expect(byKind.get('valheim')!.parseConsoleLine(fakeProfile, 'Closing socket 76561198000000000')).toEqual({
      type: 'none',
    });
    byKind.get('valheim')!.parseConsoleLine(fakeProfile, 'Got connection SteamID 76561198000000000');
    expect(
      byKind.get('valheim')!.parseConsoleLine(fakeProfile, 'Got character ZDOID from Viking : 123:1')
    ).toEqual({
      type: 'player_join',
      playerName: 'Viking',
    });
    expect(byKind.get('valheim')!.parseConsoleLine(fakeProfile, 'Closing socket 76561198000000000')).toEqual({
      type: 'player_leave',
      playerName: 'Viking',
    });
    expect(byKind.get('satisfactory')!.parseConsoleLine(fakeProfile, 'Join succeeded: Engineer')).toEqual({
      type: 'player_join',
      playerName: 'Engineer',
    });
    expect(
      byKind.get('7dtd')!.parseConsoleLine(fakeProfile, 'Player connected, entityid=1, name=Survivor, ip=1.2.3.4')
    ).toEqual({
      type: 'player_join',
      playerName: 'Survivor',
    });
    expect(byKind.get('factorio')!.parseConsoleLine(fakeProfile, '2026 [JOIN] Builder joined the game')).toEqual({
      type: 'player_join',
      playerName: 'Builder',
    });
  });

  it('detects SteamCMD binary and constructs safe app_update arguments', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-steamcmd-'));
    tempDirs.push(dir);
    const exeName = process.platform === 'win32' ? 'steamcmd.exe' : 'steamcmd.sh';
    const localSteamDir = path.join(dir, 'tools', 'steamcmd');
    fs.mkdirSync(localSteamDir, { recursive: true });
    const fakeSteamExe = path.join(localSteamDir, exeName);
    fs.writeFileSync(fakeSteamExe, 'stub');

    const detected = detectSteamCmd(dir);
    expect(detected.found).toBe(true);
    expect(detected.executablePath).toBe(fakeSteamExe);

    const args = buildSteamCmdArgs(
      {
        enabled: true,
        appId: '896660',
        branch: 'public-test',
        backupBeforeUpdate: true,
        validate: true,
      },
      'D:\\Servers\\Valheim'
    );
    expect(args).toEqual([
      '+force_install_dir',
      'D:\\Servers\\Valheim',
      '+login',
      'anonymous',
      '+app_update',
      '896660',
      '-beta',
      'public-test',
      'validate',
      '+quit',
    ]);

    expect(() =>
      buildSteamCmdArgs({ enabled: true, appId: 'bad-id', backupBeforeUpdate: true }, 'D:\\x')
    ).toThrow();

    // Ensure GlobalRuntimeConfig still loads cleanly
    expect(loadGlobalConfig(dir).rootDir).toBe(dir);

    // Factorio slash injection prevention & Minecraft IPv6/wildcard ready matching
    const adapters = new Map(createDefaultAdapters().map((a) => [a.kind, a]));
    const factorio = adapters.get('factorio')!;
    const facProfile = validateProfile({
      id: 'fac-test',
      name: 'Factorio',
      adapter: 'factorio',
      launch: { workingDir: dir, executable: process.execPath, args: [] },
    });
    const sent: string[] = [];
    const chan = {
      isManagedProcessRunning: () => true,
      writeStdin: (line: string) => {
        sent.push(line);
        return true;
      },
    };
    await factorio.broadcast!(facProfile, chan, '/quit');
    expect(sent[0]).toBe('[公告] /quit');

    const mc = new MinecraftAdapter();
    expect(mc.parseConsoleLine(facProfile, '[Server thread/INFO]: Starting Minecraft server on [::]:25566')).toEqual({
      type: 'listening',
      port: 25566,
    });
  });
});
