export type Locale = 'zh-TW' | 'en';
export type LocaleSetting = 'auto' | Locale;

export function normalizeLocaleSetting(raw?: string | null): LocaleSetting {
  const clean = String(raw ?? '').trim().toLowerCase();
  if (clean === 'en' || clean.startsWith('en-')) return 'en';
  if (clean === 'zh-tw' || clean === 'zh_tw' || clean === 'zh' || clean === 'zh-hant') {
    return 'zh-TW';
  }
  return 'auto';
}

export function resolveLocale(setting?: string | null, systemLocale?: string): Locale {
  const normalized = normalizeLocaleSetting(setting);
  if (normalized === 'en' || normalized === 'zh-TW') {
    return normalized;
  }
  const sys = String(
    systemLocale ??
      (() => {
        try {
          return Intl.DateTimeFormat().resolvedOptions().locale;
        } catch {
          return 'en';
        }
      })()
  )
    .trim()
    .toLowerCase();
  return sys.startsWith('zh') ? 'zh-TW' : 'en';
}

export class AppError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly params?: Record<string, string | number>
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const CORE_ERRORS: Record<string, Record<Locale, string>> = {
  ERR_PROFILE_NOT_FOUND: {
    'zh-TW': '找不到伺服器設定檔 ({id})',
    en: 'Server profile not found ({id})',
  },
  ERR_INVALID_PROFILE_ID: {
    'zh-TW': '無效的伺服器設定檔 ID',
    en: 'Invalid server profile ID',
  },
  ERR_AUTH_FAILED: {
    'zh-TW': '配對金鑰驗證失敗',
    en: 'Pairing key authentication failed',
  },
  ERR_AUTH_LOCKED: {
    'zh-TW': '配對金鑰錯誤次數過多，請稍後再試',
    en: 'Too many failed authentication attempts. Please try again later.',
  },
  ERR_NO_PAIRING_KEY: {
    'zh-TW': '節點尚未設定配對金鑰，已拒絕未授權連線',
    en: 'Pairing key is not configured on this node. Connection refused.',
  },
  ERR_SECURITY_LOCK_DELETE: {
    'zh-TW': '此節點已開啟安全鎖定，禁止遠端刪除伺服器檔案',
    en: 'Security Lock is enabled on this node. Remote file deletion is blocked.',
  },
  ERR_SECURITY_LOCK_EDIT: {
    'zh-TW': '此節點已開啟安全鎖定，禁止遠端新增設定檔或修改執行檔／工作目錄',
    en: 'Security Lock is enabled on this node. Remote profile creation or path edits are blocked.',
  },
  ERR_FINGERPRINT_MISMATCH: {
    'zh-TW': '主機指紋變更（疑似 IP 異動或區網偽造），請核對後重新配對',
    en: 'Host fingerprint changed (possible IP change or LAN spoofing). Verify and re-pair.',
  },
  ERR_CORS_REJECTED: {
    'zh-TW': '拒絕跨來源瀏覽器請求',
    en: 'Cross-origin browser requests are rejected.',
  },
  ERR_MISSING_SHA256: {
    'zh-TW': 'Release 缺少 SHA256SUMS.txt 完整性校驗檔，已基於安全考量取消更新',
    en: 'Release is missing SHA256SUMS.txt checksums. Update cancelled for security.',
  },
  ERR_SHA256_MISMATCH: {
    'zh-TW': 'SHA-256 校驗失敗，更新檔可能已毀損',
    en: 'SHA-256 verification failed. The update package may be corrupted or tampered with.',
  },
  ERR_SERVER_BUSY: {
    'zh-TW': '伺服器目前正在執行其他操作，請稍後再試',
    en: 'Server is busy with another operation. Please try again later.',
  },
  ERR_NOT_RUNNING: {
    'zh-TW': '伺服器目前未運行',
    en: 'Server is not currently running.',
  },
  ERR_BACKUP_DISABLED: {
    'zh-TW': '此伺服器未啟用備份功能',
    en: 'Backups are disabled for this server.',
  },
};

export function interpolate(
  template: string,
  params?: Record<string, string | number>
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) =>
    params[key] !== undefined ? String(params[key]) : `{${key}}`
  );
}

export function formatCoreError(
  code: string,
  locale: Locale,
  params?: Record<string, string | number>
): string {
  const entry = CORE_ERRORS[code];
  if (!entry) return code;
  return interpolate(entry[locale] || entry['zh-TW'], params);
}

const EXACT_EN_ERROR_MAP: Array<[string | RegExp, string]> = [
  [/^找不到伺服器設定檔\s*[:(]?\s*([^)]+)?\)?$/, 'Server profile not found ($1)'],
  [/^無效的伺服器設定檔 ID$/, 'Invalid server profile ID'],
  [/^無效的 URL 編碼$/, 'Invalid URL encoding'],
  [/^配對金鑰驗證失敗$/, 'Pairing key authentication failed'],
  [/^配對金鑰簽章驗證失敗$/, 'Pairing HMAC signature verification failed'],
  [/^配對簽章格式無效或時間戳已過期$/, 'Invalid signature format or expired timestamp'],
  [/^偵測到重放請求 \(nonce 已使用\)$/, 'Replay request detected (nonce already used)'],
  [/^配對金鑰錯誤次數過多，請稍後再試$/, 'Too many failed attempts. Please try again later.'],
  [/^節點尚未設定配對金鑰，已拒絕未授權連線$/, 'Pairing key is not configured on this node. Connection refused.'],
  [/^此節點已開啟安全鎖定，禁止遠端刪除伺服器檔案$/, 'Security Lock is enabled: remote file deletion is blocked.'],
  [
    /^此節點已開啟安全鎖定，禁止遠端新增設定檔或修改執行檔／工作目錄$/,
    'Security Lock is enabled: remote profile creation or path edits are blocked.',
  ],
  [
    /^主機指紋變更（疑似 IP 異動或區網偽造），請核對後重新配對$/,
    'Host fingerprint changed (possible IP change or LAN spoofing). Please verify and re-pair.',
  ],
  [/^拒絕跨來源瀏覽器請求$/, 'Cross-origin browser request rejected'],
  [/^節點即時事件連線數已達上限$/, 'Maximum SSE client limit reached on this node'],
  [/^請求過於頻繁，請稍後再試$/, 'Too many requests. Please slow down.'],
  [/^目前已是最新版本(?:，無需更新)?$/, 'You are already on the latest version.'],
  [
    /^Release 缺少 SHA256SUMS\.txt 完整性校驗檔，已基於安全考量取消更新$/,
    'Release is missing SHA256SUMS.txt checksum file. Update cancelled for security.',
  ],
  [/^該 Release 找不到適合目前 Windows 版本的安裝檔資產$/, 'No compatible Windows release asset found.'],
  [/^更新倉庫格式不正確.*$/, 'Invalid repository format. Use "owner/repo".'],
  [/^不允許開啟未授權的資料夾路徑$/, 'Opening unauthorized folder path is not allowed.'],
  [/^無效的網址格式$/, 'Invalid URL format'],
  [/^找不到伺服器工作目錄[:\s]*(.*)$/, 'Server working directory not found: $1'],
  [/^找不到啟動執行檔[:\s]*(.*)$/, 'Server executable not found: $1'],
  [/^未設定啟動執行檔路徑 \(executable\)$/, 'Executable path is not configured.'],
  [/^尚未設定伺服器工作目錄(?:\s*\(workingDir\))?$/, 'Server working directory is not configured.'],
  [/^非法的模組檔名$/, 'Invalid mod file name'],
  [/^只支援 \.jar 或 \.jar\.disabled 模組檔案$/, 'Only .jar or .jar.disabled mod files are supported'],
  [/^檔案路徑超出 mods 目錄範圍$/, 'File path escapes the mods directory'],
  [/^尚未設定 Discord Bot Token$/, 'Discord Bot Token is not configured'],
  [/^尚未填寫狀態同步頻道 ID \(statusChannelId\)$/, 'Status channel ID (statusChannelId) is empty'],
  [/^Discord 機器人尚未連線就緒.*$/, 'Discord bot is not ready yet. Enable it and configure a valid token first.'],
  [/^找不到遠端機台[:\s]*(.*)$/, 'Remote node not found: $1'],
  [/^請輸入機台 IP 或主機名稱$/, 'Please enter a host IP or hostname'],
  [/^請輸入配對金鑰$/, 'Please enter a pairing key'],
  [/^配對金鑰錯誤或被暫時鎖定.*$/, 'Invalid pairing key or temporarily locked out.'],
  [/^已手動斷開連線$/, 'Manually disconnected'],
  [/^連線已中斷$/, 'Connection lost'],
  [/^請輸入有效的玩家名稱（不可包含空白）$/, 'Please enter a valid player name (no spaces).'],
  [/^玩家名稱格式不正確（不可為空或包含空白）$/, 'Invalid player name (cannot be empty or contain spaces).'],
  [/^此伺服器目前未啟用備份.*$/, 'Backups are disabled for this server.'],
  [/^遠端機台暫不支援直接安裝本機 \.jar 模組$/, 'Direct local .jar upload to remote nodes is not supported.'],
  [/^不允許開啟非 HTTP\/HTTPS 協定[:\s]*(.*)$/, 'Disallowed URL protocol: $1'],
];

export function translateBackendError(raw: unknown, locale: Locale): string {
  let msg = raw instanceof Error ? raw.message : String(raw ?? '');
  // Strip Electron IPC wrapper prefix if present
  msg = msg.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, '').trim();
  if (raw instanceof AppError) {
    return formatCoreError(raw.code, locale, raw.params);
  }
  if (locale === 'zh-TW' || !msg) return msg;

  for (const [pattern, replacement] of EXACT_EN_ERROR_MAP) {
    if (pattern instanceof RegExp) {
      if (pattern.test(msg)) {
        return msg.replace(pattern, replacement).replace(/\(\s*\)/g, '').trim();
      }
    } else if (msg === pattern) {
      return replacement;
    }
  }
  return msg;
}
