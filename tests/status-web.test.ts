import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadGlobalConfig, ServerManager, validateProfile } from '@gsm/core';
import { StatusWebServer } from '@gsm/status-web';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('StatusWebServer', () => {
  it('serves only publicVisible servers on /api/servers and renders status HTML', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-web-'));
    tempDirs.push(rootDir);

    const manager = new ServerManager(loadGlobalConfig(rootDir));
    manager.upsertProfile(
      validateProfile({
        id: 'public-mc',
        name: 'Public Cobblemon',
        adapter: 'minecraft',
        publicVisible: true,
        launch: { workingDir: rootDir, executable: 'java', args: [] },
        publicInfo: {
          connectAddress: 'play.cobble.tw:25565',
          modpackUrl: 'https://example.com/modpack.zip',
          modpackLabel: 'Cobblemon 整合包',
        },
      })
    );
    manager.upsertProfile(
      validateProfile({
        id: 'private-mc',
        name: 'Hidden Test',
        adapter: 'minecraft',
        publicVisible: false,
        launch: { workingDir: rootDir, executable: 'java', args: [] },
      })
    );

    const web = new StatusWebServer(manager, { host: '127.0.0.1', port: 0 });
    const info = await web.start();

    try {
      expect(info.running).toBe(true);
      const apiRes = await fetch(`http://127.0.0.1:${info.port}/api/servers`);
      expect(apiRes.status).toBe(200);
      const json = (await apiRes.json()) as {
        servers: Array<{ profileId: string; connectAddress?: string; modpackUrl?: string; history24h?: unknown[] }>;
      };
      expect(json.servers.map((s) => s.profileId)).toEqual(['public-mc']);
      expect(json.servers[0]?.connectAddress).toBe('play.cobble.tw:25565');
      expect(json.servers[0]?.modpackUrl).toBe('https://example.com/modpack.zip');
      expect(Array.isArray(json.servers[0]?.history24h)).toBe(true);

      const metaRes = await fetch(`http://127.0.0.1:${info.port}/api/public-meta`);
      expect((await metaRes.json()) as { adminEnabled: boolean }).toEqual({ adminEnabled: false });

      // Admin route must be disabled (404) when no adminPassword configured
      const disabledAdm = await fetch(`http://127.0.0.1:${info.port}/api/admin/servers`);
      expect(disabledAdm.status).toBe(404);

      const htmlRes = await fetch(`http://127.0.0.1:${info.port}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('遊戲伺服器即時狀態');
    } finally {
      await web.stop();
    }
  });

  it('supports optional session-protected remote admin login and server queries', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsm-web-adm-'));
    tempDirs.push(rootDir);

    const manager = new ServerManager(loadGlobalConfig(rootDir));
    manager.upsertProfile(
      validateProfile({
        id: 'private-mc',
        name: 'Hidden Test',
        adapter: 'minecraft',
        publicVisible: false,
        launch: { workingDir: rootDir, executable: 'java', args: [] },
      })
    );

    const web = new StatusWebServer(manager, {
      host: '127.0.0.1',
      port: 0,
      adminPassword: 'super-secret-pass',
    });
    const info = await web.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;
      const unauth = await fetch(`${base}/api/admin/servers`);
      expect(unauth.status).toBe(401);

      const wrong = await fetch(`${base}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      });
      expect(wrong.status).toBe(401);

      const okLogin = await fetch(`${base}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'super-secret-pass' }),
      });
      expect(okLogin.status).toBe(200);
      const setCookie = okLogin.headers.get('set-cookie') || '';
      const cookieHeader = setCookie.split(';')[0] || '';
      expect(cookieHeader).toContain('gsm_admin_sid=');

      const admServers = await fetch(`${base}/api/admin/servers`, {
        headers: { Cookie: cookieHeader },
      });
      expect(admServers.status).toBe(200);
      const body = (await admServers.json()) as { servers: Array<{ snapshot: { profileId: string } }> };
      expect(body.servers.map((s) => s.snapshot.profileId)).toEqual(['private-mc']);
    } finally {
      await web.stop();
    }
  });
});
