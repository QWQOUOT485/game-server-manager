const DISCORD_API_BASE = 'https://discord.com/api/v10';
const DISCORD_CDN_BASE = 'https://cdn.discordapp.com';

export interface DiscordBotProfileInfo {
  id: string;
  username: string;
  avatarHash: string | null;
  avatarUrl: string | null;
  bannerHash: string | null;
  bannerUrl: string | null;
  description: string;
  appName: string;
  iconHash: string | null;
}

export interface DiscordBotAppearanceUpdate {
  username?: string;
  description?: string;
  avatarDataUri?: string | null;
  syncAppIcon?: boolean;
  bannerDataUri?: string | null;
}

export type FetchLike = typeof fetch;

interface DiscordUserResponse {
  id?: string;
  username?: string;
  avatar?: string | null;
  banner?: string | null;
  message?: string;
}

interface DiscordAppResponse {
  id?: string;
  name?: string;
  description?: string | null;
  icon?: string | null;
  message?: string;
}

function requireToken(token: string): string {
  const clean = String(token || '').trim();
  if (!clean) {
    throw new Error('請先設定並儲存有效的 Discord Bot Token');
  }
  return clean;
}

function buildAvatarUrl(userId: string | undefined, hash: string | null | undefined): string | null {
  if (!userId || !hash) return null;
  const ext = hash.startsWith('a_') ? 'gif' : 'png';
  return `${DISCORD_CDN_BASE}/avatars/${userId}/${hash}.${ext}?size=256`;
}

function buildBannerUrl(userId: string | undefined, hash: string | null | undefined): string | null {
  if (!userId || !hash) return null;
  const ext = hash.startsWith('a_') ? 'gif' : 'png';
  return `${DISCORD_CDN_BASE}/banners/${userId}/${hash}.${ext}?size=600`;
}

async function parseDiscordJson<T>(res: Response): Promise<T> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  if (res.ok) {
    return body as T;
  }

  const rawMsg = typeof body.message === 'string' ? body.message : `HTTP ${res.status}`;
  if (res.status === 401 || res.status === 403) {
    throw new Error('Discord Bot Token 無效或權限不足，請確認 Token 是否正確');
  }
  if (res.status === 429) {
    throw new Error('Discord API 操作過於頻繁（Rate Limit），請稍候幾分鐘再試');
  }
  if (res.status === 400) {
    throw new Error(`圖片或欄位格式不符 Discord 規範：${rawMsg}`);
  }
  throw new Error(`Discord API 請求失敗 (${res.status})：${rawMsg}`);
}

/**
 * Fetch current bot user & application profile metadata from Discord REST v10.
 */
export async function fetchDiscordBotProfile(
  token: string,
  fetchImpl: FetchLike = fetch
): Promise<DiscordBotProfileInfo> {
  const cleanToken = requireToken(token);
  const headers = { Authorization: `Bot ${cleanToken}` };

  const [userRes, appRes] = await Promise.all([
    fetchImpl(`${DISCORD_API_BASE}/users/@me`, { headers, signal: AbortSignal.timeout(10_000) }),
    fetchImpl(`${DISCORD_API_BASE}/applications/@me`, { headers, signal: AbortSignal.timeout(10_000) }),
  ]);

  const user = await parseDiscordJson<DiscordUserResponse>(userRes);
  const app = await parseDiscordJson<DiscordAppResponse>(appRes);
  const id = String(user.id || app.id || '');

  return {
    id,
    username: String(user.username || app.name || 'Bot'),
    avatarHash: user.avatar ?? null,
    avatarUrl: buildAvatarUrl(id, user.avatar),
    bannerHash: user.banner ?? null,
    bannerUrl: buildBannerUrl(id, user.banner),
    description: String(app.description ?? ''),
    appName: String(app.name || user.username || 'Bot'),
    iconHash: app.icon ?? null,
  };
}

/**
 * Update Discord bot username, avatar, banner, and/or application description (About Me).
 */
export async function updateDiscordBotProfile(
  token: string,
  update: DiscordBotAppearanceUpdate,
  fetchImpl: FetchLike = fetch
): Promise<DiscordBotProfileInfo> {
  const cleanToken = requireToken(token);
  const headers = {
    Authorization: `Bot ${cleanToken}`,
    'Content-Type': 'application/json',
  };

  if (update.description !== undefined && update.description.length > 400) {
    throw new Error('機器人簡介（關於我）不可超過 400 個字元');
  }
  if (update.username !== undefined) {
    const trimmedName = update.username.trim();
    if (trimmedName.length < 2 || trimmedName.length > 32) {
      throw new Error('機器人名稱長度需介於 2 到 32 個字元之間');
    }
  }

  const userBody: Record<string, unknown> = {};
  if (update.username !== undefined) {
    userBody.username = update.username.trim();
  }
  if (update.avatarDataUri !== undefined) {
    userBody.avatar = update.avatarDataUri;
  }
  if (update.bannerDataUri !== undefined) {
    userBody.banner = update.bannerDataUri;
  }

  let user: DiscordUserResponse | null = null;
  if (Object.keys(userBody).length > 0) {
    const uRes = await fetchImpl(`${DISCORD_API_BASE}/users/@me`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(userBody),
      signal: AbortSignal.timeout(15_000),
    });
    user = await parseDiscordJson<DiscordUserResponse>(uRes);
  }

  const appBody: Record<string, unknown> = {};
  if (update.description !== undefined) {
    appBody.description = update.description;
  }
  if (update.avatarDataUri !== undefined && update.syncAppIcon !== false) {
    appBody.icon = update.avatarDataUri;
  }

  let app: DiscordAppResponse | null = null;
  if (Object.keys(appBody).length > 0) {
    const aRes = await fetchImpl(`${DISCORD_API_BASE}/applications/@me`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify(appBody),
      signal: AbortSignal.timeout(15_000),
    });
    app = await parseDiscordJson<DiscordAppResponse>(aRes);
  }

  // Only GET resources that were not just returned by PATCH
  if (!user || !app) {
    const authOnly = { Authorization: `Bot ${cleanToken}` };
    if (!user) {
      user = await parseDiscordJson<DiscordUserResponse>(
        await fetchImpl(`${DISCORD_API_BASE}/users/@me`, {
          headers: authOnly,
          signal: AbortSignal.timeout(10_000),
        })
      );
    }
    if (!app) {
      app = await parseDiscordJson<DiscordAppResponse>(
        await fetchImpl(`${DISCORD_API_BASE}/applications/@me`, {
          headers: authOnly,
          signal: AbortSignal.timeout(10_000),
        })
      );
    }
  }

  const id = String(user.id || app.id || '');
  return {
    id,
    username: String(user.username || app.name || 'Bot'),
    avatarHash: user.avatar ?? null,
    avatarUrl: buildAvatarUrl(id, user.avatar),
    bannerHash: user.banner ?? null,
    bannerUrl: buildBannerUrl(id, user.banner),
    description: String(app.description ?? ''),
    appName: String(app.name || user.username || 'Bot'),
    iconHash: app.icon ?? null,
  };
}
