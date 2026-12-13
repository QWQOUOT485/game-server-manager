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
      const json = (await apiRes.json()) as { servers: Array<{ profileId: string }> };
      expect(json.servers.map((s) => s.profileId)).toEqual(['public-mc']);

      const htmlRes = await fetch(`http://127.0.0.1:${info.port}/`);
      expect(htmlRes.status).toBe(200);
      const html = await htmlRes.text();
      expect(html).toContain('遊戲伺服器即時狀態');
    } finally {
      await web.stop();
    }
  });
});
