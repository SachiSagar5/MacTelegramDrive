import crypto from 'crypto';
import fs from 'fs';
import { createRequire } from 'module';
import os from 'os';
import path from 'path';
import {
  Api,
  TelegramClient,
  sessions,
  client as tgClientLib,
  helpers,
  extensions,
  errors as tgErrors,
} from 'telegram';
import type {
  DriveFilePart,
  DriveIndex,
  DriveItem,
  ResumableUploadInitResponse,
  ResumableUploadStatusResponse,
  TelegramAccountInfo,
  WebDavMountInfo,
} from '../src/types/drive.ts';

const require = createRequire(import.meta.url);
const { ConnectionTCPFull, ConnectionTCPObfuscated } = require('telegram/network/connection') as {
  ConnectionTCPFull: new (...args: unknown[]) => unknown;
  ConnectionTCPObfuscated: new (...args: unknown[]) => unknown;
};

const { StringSession } = sessions;
const { CustomFile } = tgClientLib.uploads;
const { PromisedNetSockets, PromisedWebSockets } = extensions;

type TelegramTransport = 'tcp443' | 'wss';

const TELEGRAM_IPV4_DCS: Record<number, string> = {
  1: '149.154.175.53',
  2: '149.154.167.51',
  3: '149.154.175.100',
  4: '149.154.167.91',
  5: '91.108.56.130',
};

const TELEGRAM_WSS_DCS: Record<number, string> = {
  1: 'pluto.web.telegram.org',
  2: 'venus.web.telegram.org',
  3: 'aurora.web.telegram.org',
  4: 'vesta.web.telegram.org',
  5: 'flora.web.telegram.org',
};

const DRIVE_CHANNEL_TITLE = 'TeleMount Drive';
const INDEX_CAPTION_TAG = '#telemount-index-v1';
const INDEX_FILENAME = 'telemount-index.json';
const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
const PENDING_QR_TTL_MS = 5 * 60 * 1000;
const UPLOAD_CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks (resumable, Cloud Run friendly)
const TELEGRAM_MAX_PART_BYTES = 1900 * 1024 * 1024; // 1.9 GiB per Telegram message (Tele2Drive-style splitting for >2 GB files)
const UPLOAD_SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours resume window
const UPLOAD_TMP_DIR = path.resolve(os.tmpdir(), 'telemount-uploads');
const DATA_STORE_DIR = process.env.TELEMOUNT_DATA_DIR?.trim()
  ? path.resolve(process.env.TELEMOUNT_DATA_DIR.trim())
  : os.tmpdir();
if (!fs.existsSync(DATA_STORE_DIR)) {
  fs.mkdirSync(DATA_STORE_DIR, { recursive: true, mode: 0o700 });
}
const PERSISTED_SESSIONS_FILE = path.resolve(DATA_STORE_DIR, 'telemount-sessions.enc.json');

export class TelegramAuthError extends Error {
  code: string;
  floodSeconds?: number;
  suggestQr?: boolean;

  constructor(message: string, opts: { code?: string; floodSeconds?: number; suggestQr?: boolean } = {}) {
    super(message);
    this.name = 'TelegramAuthError';
    this.code = opts.code ?? 'TELEGRAM_AUTH_ERROR';
    this.floodSeconds = opts.floodSeconds;
    this.suggestQr = opts.suggestQr;
  }
}

interface PendingLogin {
  client: TelegramClient;
  phoneNumber: string;
  phoneCodeHash: string;
  createdAt: number;
}

interface PendingQrLogin {
  qrFlowId: string;
  client: TelegramClient;
  transport: TelegramTransport;
  dcId: number;
  qrUrl: string;
  expires: number;
  createdAt: number;
  lastCheckedAt: number;
  updateReceived: boolean;
  needsPassword: boolean;
  inFlightCheck: Promise<void> | null;
  authorizedSession: ActiveSession | null;
  error: string | null;
}

interface PersistedSessionRecord {
  token: string;
  sessionString: string;
  transport: TelegramTransport;
  webdavUser: string;
  webdavPass: string;
  savedAt: string;
}

export interface ActiveSession {
  token: string;
  client: TelegramClient;
  account: TelegramAccountInfo;
  storageEntity: Api.TypeEntityLike;
  storageChannelId: string | null;
  chatEntities: Map<string, Api.TypeEntityLike>;
  indexMessageId: number | null;
  index: DriveIndex;
  webdavUser: string;
  webdavPass: string;
  lastSyncedAt: string;
}

interface ResumableUploadRecord {
  uploadId: string;
  ownerAccountId: string;
  fingerprint: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  parentId: string | null;
  filePath: string;
  uploadedBytes: number;
  state: 'uploading' | 'syncing_telegram' | 'completed' | 'error';
  telegramProgress: number;
  error?: string;
  item?: DriveItem;
  updatedAt: number;
}

const pendingLogins = new Map<string, PendingLogin>();
const pendingQrLogins = new Map<string, PendingQrLogin>();
const activeSessions = new Map<string, ActiveSession>();
const sessionRestorePromises = new Map<string, Promise<ActiveSession | null>>();
const uploadRecords = new Map<string, ResumableUploadRecord>();

function ensureUploadTmpDir(): void {
  if (!fs.existsSync(UPLOAD_TMP_DIR)) {
    fs.mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
  }
}

function resolveUploadFilePath(uploadId: string): string {
  if (!/^[a-f0-9]{48}$/.test(uploadId)) {
    throw new Error('Invalid upload identifier.');
  }
  ensureUploadTmpDir();
  const resolved = path.resolve(UPLOAD_TMP_DIR, `${uploadId}.part`);
  if (!resolved.startsWith(UPLOAD_TMP_DIR + path.sep)) {
    throw new Error('Invalid upload staging path.');
  }
  return resolved;
}

function cleanupExpiredUploads(): void {
  const now = Date.now();
  for (const [id, rec] of uploadRecords.entries()) {
    if (now - rec.updatedAt > UPLOAD_SESSION_TTL_MS && rec.state !== 'syncing_telegram') {
      fs.promises.unlink(rec.filePath).catch(() => undefined);
      uploadRecords.delete(id);
    }
  }
}

export function getTelegramEnvConfig(): { apiId: number; apiHash: string } | null {
  const rawId = process.env.TELEGRAM_API_ID?.trim();
  const apiHash = process.env.TELEGRAM_API_HASH?.trim();
  if (!rawId || !apiHash) return null;
  const apiId = Number.parseInt(rawId, 10);
  if (!Number.isFinite(apiId) || apiId <= 0) return null;
  return { apiId, apiHash };
}

export function isTelegramConfigured(): boolean {
  return getTelegramEnvConfig() !== null;
}

export function sanitizeItemName(raw: string): string {
  const cleaned = raw
    .replace(/[\r\n\t\0]/g, '')
    .replace(/[\\/]/g, '-')
    .replace(/\.\.+/g, '.')
    .trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return 'Untitled';
  }
  return cleaned.slice(0, 180);
}

export function normalizePhoneNumber(phone: string): string | null {
  const compact = phone.replace(/[\s\-()]/g, '');
  const normalized = compact.startsWith('+') ? compact : `+${compact}`;
  if (!/^\+[1-9]\d{6,14}$/.test(normalized)) {
    return null;
  }
  return normalized;
}

export function guessMimeType(filename: string, fallback = 'application/octet-stream'): string {
  const ext = filename.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    txt: 'text/plain',
    md: 'text/markdown',
    markdown: 'text/markdown',
    json: 'application/json',
    js: 'text/javascript',
    mjs: 'text/javascript',
    ts: 'text/typescript',
    tsx: 'text/typescript',
    jsx: 'text/javascript',
    css: 'text/css',
    html: 'text/html',
    xml: 'application/xml',
    yaml: 'text/yaml',
    yml: 'text/yaml',
    csv: 'text/csv',
    py: 'text/x-python',
    sh: 'text/x-shellscript',
    sql: 'text/x-sql',
    swift: 'text/x-swift',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
    ico: 'image/x-icon',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    webm: 'video/webm',
    ogv: 'video/ogg',
    avi: 'video/x-msvideo',
    '3gp': 'video/3gpp',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/opus',
    flac: 'audio/flac',
    weba: 'audio/webm',
    zip: 'application/zip',
    tar: 'application/x-tar',
    gz: 'application/gzip',
    dmg: 'application/x-apple-diskimage',
    iso: 'application/x-iso9660-image',
  };
  return map[ext] || fallback;
}

export function resolvePlaybackMimeType(item: DriveItem): string {
  const fromExt = guessMimeType(item.name, '');
  if (fromExt) return fromExt;
  if (item.mimeType && item.mimeType !== 'application/octet-stream') {
    return item.mimeType;
  }
  return 'application/octet-stream';
}

function createTelegramClient(
  cfg: { apiId: number; apiHash: string },
  options: { dcId?: number; transport?: TelegramTransport; sessionString?: string; forAuth?: boolean } = {}
): TelegramClient {
  const dcId = options.dcId && TELEGRAM_IPV4_DCS[options.dcId] ? options.dcId : 4;
  const transport: TelegramTransport = options.transport ?? 'wss';
  const session = new StringSession(options.sessionString ?? '');

  if (!options.sessionString) {
    if (transport === 'wss') {
      session.setDC(dcId, TELEGRAM_WSS_DCS[dcId] ?? TELEGRAM_WSS_DCS[4], 443);
    } else {
      session.setDC(dcId, TELEGRAM_IPV4_DCS[dcId] ?? TELEGRAM_IPV4_DCS[4], 443);
    }
  }

  const isAuth = Boolean(options.forAuth);
  const client = new TelegramClient(session, cfg.apiId, cfg.apiHash, {
    connectionRetries: isAuth ? 2 : 4,
    reconnectRetries: isAuth ? 0 : 5,
    autoReconnect: !isAuth,
    requestRetries: 5,
    retryDelay: 1000,
    timeout: isAuth ? 10 : 15,
    floodSleepThreshold: 15,
    useIPV6: false,
    useWSS: true, // Always port 443; WSS uses TLS WebSocket endpoints (*.web.telegram.org)
    connection: (transport === 'wss' ? ConnectionTCPObfuscated : ConnectionTCPFull) as never,
    networkSocket: (transport === 'wss' ? PromisedWebSockets : PromisedNetSockets) as never,
    deviceModel: 'MacBook Pro',
    systemVersion: 'macOS 15.0',
    appVersion: '1.4.0',
    langCode: 'en',
    systemLangCode: 'en',
  });

  // Ensure DC lookups work reliably on both WSS (valid TLS hostnames) and TCP443 (skip mediaOnly/CDN)
  const originalGetDC = client.getDC.bind(client);
  client.getDC = async (targetDcId: number, downloadDC = false, web = false) => {
    if (transport === 'wss' || web) {
      return originalGetDC(targetDcId, downloadDC, true);
    }
    try {
      const internalClient = client as unknown as {
        _config?: { dcOptions?: Array<{ id: number; ipAddress: string; ipv6?: boolean; mediaOnly?: boolean; cdn?: boolean }> };
      };
      if (!internalClient._config) {
        internalClient._config = (await client.invoke(new Api.help.GetConfig())) as unknown as {
          dcOptions?: Array<{ id: number; ipAddress: string; ipv6?: boolean; mediaOnly?: boolean; cdn?: boolean }>;
        };
      }
      const optionsList = internalClient._config?.dcOptions ?? [];
      const preferred = optionsList.find(
        (dc) => dc.id === targetDcId && !dc.ipv6 && !dc.cdn && (downloadDC ? true : !dc.mediaOnly)
      );
      if (preferred) {
        return { id: preferred.id, ipAddress: preferred.ipAddress, port: 443 };
      }
    } catch {
      // Fall back to canonical DC IPv4 map below
    }
    const fallbackIp = TELEGRAM_IPV4_DCS[targetDcId];
    if (fallbackIp) {
      return { id: targetDcId, ipAddress: fallbackIp, port: 443 };
    }
    return originalGetDC(targetDcId, downloadDC, web);
  };

  return client;
}

interface ParsedTelegramError {
  code: string;
  message: string;
  retryable: boolean;
  migrateDc?: number;
  floodSeconds?: number;
}

function formatWaitDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const mins = Math.ceil(seconds / 60);
  if (mins < 60) return `${mins} minute${mins === 1 ? '' : 's'}`;
  const hrs = Math.ceil(mins / 60);
  return `${hrs} hour${hrs === 1 ? '' : 's'}`;
}

function parseTelegramAuthError(err: unknown): ParsedTelegramError {
  if (
    err instanceof tgErrors.PhoneMigrateError ||
    err instanceof tgErrors.NetworkMigrateError ||
    err instanceof tgErrors.UserMigrateError
  ) {
    const newDc = Number(err.newDc);
    if (Number.isInteger(newDc) && newDc >= 1 && newDc <= 5) {
      return {
        code: `DC_MIGRATE_${newDc}`,
        message: `Switching to Telegram data center ${newDc}.`,
        retryable: true,
        migrateDc: newDc,
      };
    }
  }

  if (err instanceof tgErrors.FloodWaitError || err instanceof tgErrors.FloodTestPhoneWaitError) {
    const secs = Math.max(1, Number(err.seconds) || 60);
    return {
      code: `FLOOD_WAIT_${secs}`,
      message: `Telegram rate-limited login attempts for this phone number. Please wait ${formatWaitDuration(secs)} and try again.`,
      retryable: false,
      floodSeconds: secs,
    };
  }

  const rawCode =
    typeof err === 'object' && err !== null && 'errorMessage' in err && typeof (err as { errorMessage?: unknown }).errorMessage === 'string'
      ? (err as { errorMessage: string }).errorMessage
      : '';
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown Telegram error');
  const upper = `${rawCode} ${rawMessage}`.toUpperCase();

  const migrateMatch = upper.match(/(?:PHONE|NETWORK|USER)_MIGRATE_(\d+)/);
  if (migrateMatch) {
    const newDc = Number.parseInt(migrateMatch[1], 10);
    if (newDc >= 1 && newDc <= 5) {
      return {
        code: migrateMatch[0],
        message: `Switching to Telegram data center ${newDc}.`,
        retryable: true,
        migrateDc: newDc,
      };
    }
  }

  const floodMatch = upper.match(/FLOOD_WAIT_(\d+)/);
  if (floodMatch) {
    const secs = Math.max(1, Number.parseInt(floodMatch[1], 10));
    return {
      code: `FLOOD_WAIT_${secs}`,
      message: `Telegram rate-limited login attempts for this phone number. Please wait ${formatWaitDuration(secs)} and try again.`,
      retryable: false,
      floodSeconds: secs,
    };
  }

  if (upper.includes('PHONE_NUMBER_INVALID')) {
    return {
      code: 'PHONE_NUMBER_INVALID',
      message: 'Telegram rejected this phone number. Include your country code (for example, +1 415 555 0199).',
      retryable: false,
    };
  }
  if (upper.includes('PHONE_NUMBER_BANNED')) {
    return {
      code: 'PHONE_NUMBER_BANNED',
      message: 'This phone number is restricted or banned by Telegram.',
      retryable: false,
    };
  }
  if (upper.includes('PHONE_NUMBER_FLOOD') || upper.includes('PHONE_PASSWORD_FLOOD')) {
    return {
      code: 'PHONE_NUMBER_FLOOD',
      message: 'Too many recent Telegram login attempts for this number. Please wait before trying again.',
      retryable: false,
    };
  }
  if (upper.includes('PHONE_NUMBER_UNOCCUPIED')) {
    return {
      code: 'PHONE_NUMBER_UNOCCUPIED',
      message: 'No existing Telegram account was found for this phone number. Register in the Telegram mobile app first.',
      retryable: false,
    };
  }
  if (upper.includes('API_ID_INVALID') || upper.includes('API_ID_PUBLISHED_FLOOD')) {
    return {
      code: rawCode || 'API_ID_INVALID',
      message:
        'Telegram rejected the server API credentials. Verify TELEGRAM_API_ID and TELEGRAM_API_HASH in Settings → Secrets.',
      retryable: false,
    };
  }
  if (upper.includes('SEND_CODE_UNAVAILABLE')) {
    return {
      code: 'SEND_CODE_UNAVAILABLE',
      message: 'Telegram cannot deliver a login code to this number right now. Open your Telegram app and try again shortly.',
      retryable: false,
    };
  }
  if (upper.includes('PHONE_CODE_INVALID')) {
    return {
      code: 'PHONE_CODE_INVALID',
      message: 'Incorrect verification code. Check the latest message from Telegram and try again.',
      retryable: false,
    };
  }
  if (upper.includes('PHONE_CODE_EXPIRED')) {
    return {
      code: 'PHONE_CODE_EXPIRED',
      message: 'That verification code has expired. Request a new code and try again.',
      retryable: false,
    };
  }
  if (upper.includes('PHONE_CODE_EMPTY')) {
    return {
      code: 'PHONE_CODE_EMPTY',
      message: 'Please enter the numeric verification code sent to your Telegram app.',
      retryable: false,
    };
  }
  if (upper.includes('PASSWORD_HASH_INVALID')) {
    return {
      code: 'PASSWORD_HASH_INVALID',
      message: 'Incorrect Telegram two-step verification (2FA) password.',
      retryable: false,
    };
  }

  const isTransient =
    upper.includes('AUTH_RESTART') ||
    upper.includes('RPC_CALL_FAIL') ||
    upper.includes('RPC_MCGET_FAIL') ||
    upper.includes('CONNECTION_NOT_INITED') ||
    upper.includes('WORKER_BUSY_TOO_LONG_RETRY') ||
    upper.includes('TIMEOUT') ||
    upper.includes('ETIMEDOUT') ||
    upper.includes('ECONNRESET') ||
    upper.includes('ECONNREFUSED') ||
    upper.includes('EPIPE') ||
    upper.includes('SOCKET') ||
    upper.includes('NOT CONNECTED') ||
    upper.includes('REQUEST WAS UNSUCCESSFUL');

  const detail = (rawCode || rawMessage || 'connection error').slice(0, 140);
  return {
    code: rawCode || 'TELEGRAM_ERROR',
    message: isTransient
      ? `Telegram connection error (${detail}). Please retry in a moment.`
      : rawMessage,
    retryable: isTransient,
  };
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function destroyClientSafely(client: TelegramClient | null): Promise<void> {
  if (!client) return;
  await client.destroy().catch(() => client.disconnect().catch(() => undefined));
}

async function sendRawMtprotoRequest<T>(client: TelegramClient, request: Api.AnyRequest): Promise<T> {
  const internal = client as unknown as {
    _sender?: { send: (req: Api.AnyRequest) => Promise<T> };
    _connectedDeferred?: { promise: Promise<void> };
  };
  if (internal._connectedDeferred) {
    await internal._connectedDeferred.promise;
  }
  if (!internal._sender) {
    throw new Error('CONNECTION_NOT_INITED');
  }
  return await internal._sender.send(request);
}

function getSessionEncryptionKey(): Buffer | null {
  const cfg = getTelegramEnvConfig();
  if (!cfg) return null;
  return crypto.createHash('sha256').update(`telemount-session-v1:${cfg.apiId}:${cfg.apiHash}`).digest();
}

function readPersistedSessions(): Record<string, PersistedSessionRecord> {
  const key = getSessionEncryptionKey();
  if (!key || !fs.existsSync(PERSISTED_SESSIONS_FILE)) return {};
  try {
    const raw = fs.readFileSync(PERSISTED_SESSIONS_FILE, 'utf8');
    const payload = JSON.parse(raw) as { iv?: string; tag?: string; data?: string };
    if (!payload.iv || !payload.tag || !payload.data) return {};
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(payload.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(payload.tag, 'hex'));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(payload.data, 'hex')), decipher.final()]).toString(
      'utf8'
    );
    const parsed = JSON.parse(decrypted) as Record<string, PersistedSessionRecord>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writePersistedSessions(records: Record<string, PersistedSessionRecord>): void {
  const key = getSessionEncryptionKey();
  if (!key) return;
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(records), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = JSON.stringify({
      iv: iv.toString('hex'),
      tag: tag.toString('hex'),
      data: encrypted.toString('hex'),
    });
    fs.writeFileSync(PERSISTED_SESSIONS_FILE, out, { mode: 0o600 });
  } catch {
    // Non-fatal if temp filesystem is read-only
  }
}

function persistSessionRecord(session: ActiveSession, transport: TelegramTransport): void {
  try {
    const savedSession = session.client.session.save();
    if (typeof savedSession !== 'string' || !savedSession) return;
    const all = readPersistedSessions();
    all[session.token] = {
      token: session.token,
      sessionString: savedSession,
      transport,
      webdavUser: session.webdavUser,
      webdavPass: session.webdavPass,
      savedAt: new Date().toISOString(),
    };
    writePersistedSessions(all);
  } catch {
    // Non-fatal
  }
}

function removePersistedSessionRecord(token: string): void {
  const all = readPersistedSessions();
  if (token in all) {
    delete all[token];
    writePersistedSessions(all);
  }
}

function cleanupExpiredPendingLogins(): void {
  const now = Date.now();
  for (const [id, pending] of pendingLogins.entries()) {
    if (now - pending.createdAt > PENDING_LOGIN_TTL_MS) {
      destroyClientSafely(pending.client).catch(() => undefined);
      pendingLogins.delete(id);
    }
  }
  for (const [id, qr] of pendingQrLogins.entries()) {
    if (now - qr.createdAt > PENDING_QR_TTL_MS) {
      if (!qr.authorizedSession) {
        destroyClientSafely(qr.client).catch(() => undefined);
      }
      pendingQrLogins.delete(id);
    }
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function finalizeAuthorizedSession(
  client: TelegramClient,
  options: {
    fallbackPhone?: string;
    transport?: TelegramTransport;
    existingToken?: string;
    existingWebdavUser?: string;
    existingWebdavPass?: string;
    fastRestore?: boolean;
  } = {}
): Promise<ActiveSession> {
  const me = await withTimeout(client.getMe(), 10000, 'Telegram getMe');
  const { storageEntity, storageChannelId, storageTitle } = await withTimeout(
    resolveOrCreateStorageChannel(client),
    12000,
    'Telegram storage channel lookup'
  );

  const account: TelegramAccountInfo = {
    id: String(me.id),
    firstName: 'firstName' in me && me.firstName ? me.firstName : 'Telegram',
    lastName: 'lastName' in me && me.lastName ? me.lastName : '',
    username: 'username' in me && me.username ? me.username : '',
    phone: 'phone' in me && me.phone ? `+${me.phone}` : options.fallbackPhone || '',
    storageTitle,
  };

  const token = options.existingToken || crypto.randomBytes(32).toString('hex');
  const webdavUser = options.existingWebdavUser || `tg_${crypto.randomBytes(6).toString('hex')}`;
  const webdavPass = options.existingWebdavPass || crypto.randomBytes(16).toString('hex');

  const chatEntities = new Map<string, Api.TypeEntityLike>();
  chatEntities.set('me', 'me');
  if (storageChannelId) {
    chatEntities.set(storageChannelId, storageEntity);
  }

  // Hydrate immediately from local mirror if available so desktop app boots in milliseconds
  const cachedIndex = readLocalIndexMirror(account.id);

  const session: ActiveSession = {
    token,
    client,
    account,
    storageEntity,
    storageChannelId,
    chatEntities,
    indexMessageId: null,
    index: cachedIndex ?? {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: [],
    },
    webdavUser,
    webdavPass,
    lastSyncedAt: cachedIndex?.updatedAt || new Date().toISOString(),
  };

  // Enable bounded auto-reconnect now that the client is authenticated
  const internalClient = client as unknown as {
    _autoReconnect?: boolean;
    _reconnectRetries?: number;
    _sender?: { _autoReconnect?: boolean; _reconnectRetries?: number };
  };
  internalClient._autoReconnect = true;
  internalClient._reconnectRetries = 5;
  if (internalClient._sender) {
    internalClient._sender._autoReconnect = true;
    internalClient._sender._reconnectRetries = 5;
  }

  activeSessions.set(token, session);
  persistSessionRecord(session, options.transport ?? 'wss');

  if (options.fastRestore && cachedIndex && cachedIndex.items.length > 0) {
    // Reconcile fresh Telegram messages in the background without blocking app startup
    void loadAndReconcileIndex(session).catch((err: unknown) => {
      console.warn(
        '[TeleMount] Background drive sync warning:',
        err instanceof Error ? err.message : String(err)
      );
    });
  } else {
    try {
      await withTimeout(loadAndReconcileIndex(session), 8000, 'Initial Telegram drive sync');
    } catch (err: unknown) {
      console.warn(
        '[TeleMount] Initial drive index sync warning (continuing in background):',
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  return session;
}

export async function startPhoneLogin(rawPhone: string): Promise<{
  authFlowId: string;
  phoneNumber: string;
  timeout: number;
}> {
  cleanupExpiredPendingLogins();
  const cfg = getTelegramEnvConfig();
  if (!cfg) {
    throw new Error('TELEGRAM_NOT_CONFIGURED');
  }

  const phoneNumber = normalizePhoneNumber(rawPhone);
  if (!phoneNumber) {
    throw new Error('Please enter a valid international phone number (for example, +1 415 555 0199).');
  }

  // Prefer TLS WebSocket (wss://*.web.telegram.org:443) first for Cloud Run reliability, falling back to TCPFull:443
  const transports: TelegramTransport[] = ['wss', 'tcp443'];
  let currentDc = 4;
  let lastParsedError: ParsedTelegramError | null = null;

  for (const transport of transports) {
    const visitedDcs = new Set<number>();
    let transientAttempts = 0;

    while (transientAttempts < 2) {
      let client: TelegramClient | null = null;
      try {
        client = createTelegramClient(cfg, { dcId: currentDc, transport, forAuth: true });
        await client.connect();

        let result: Api.auth.TypeSentCode;
        try {
          result = await sendRawMtprotoRequest<Api.auth.TypeSentCode>(
            client,
            new Api.auth.SendCode({
              phoneNumber,
              apiId: cfg.apiId,
              apiHash: cfg.apiHash,
              settings: new Api.CodeSettings({}),
            })
          );
        } catch (firstErr: unknown) {
          const parsedFirst = parseTelegramAuthError(firstErr);
          // Honor short FLOOD_WAIT (<= 10s) once on the exact same connected auth key
          if (parsedFirst.floodSeconds && parsedFirst.floodSeconds <= 10) {
            await sleepMs((parsedFirst.floodSeconds + 1) * 1000);
            result = await sendRawMtprotoRequest<Api.auth.TypeSentCode>(
              client,
              new Api.auth.SendCode({
                phoneNumber,
                apiId: cfg.apiId,
                apiHash: cfg.apiHash,
                settings: new Api.CodeSettings({}),
              })
            );
          } else {
            throw firstErr;
          }
        }

        if (!result || !('phoneCodeHash' in result) || typeof result.phoneCodeHash !== 'string') {
          await destroyClientSafely(client);
          throw new Error('Telegram returned an unexpected authentication challenge.');
        }

        const authFlowId = crypto.randomBytes(24).toString('hex');
        pendingLogins.set(authFlowId, {
          client,
          phoneNumber,
          phoneCodeHash: result.phoneCodeHash,
          createdAt: Date.now(),
        });

        return {
          authFlowId,
          phoneNumber,
          timeout: 'timeout' in result && typeof result.timeout === 'number' ? result.timeout : 120,
        };
      } catch (err: unknown) {
        await destroyClientSafely(client);
        const parsed = parseTelegramAuthError(err);
        lastParsedError = parsed;

        // Clean DC migration: immediately reconnect directly to the target DC
        if (parsed.migrateDc && !visitedDcs.has(parsed.migrateDc)) {
          visitedDcs.add(currentDc);
          currentDc = parsed.migrateDc;
          continue;
        }

        if (parsed.floodSeconds) {
          throw new TelegramAuthError(
            `Telegram is temporarily throttling phone login codes from this cloud server (FLOOD_WAIT_${parsed.floodSeconds}s). Use QR Code Login to sign in immediately without SMS limits.`,
            {
              code: 'FLOOD_WAIT',
              floodSeconds: parsed.floodSeconds,
              suggestQr: true,
            }
          );
        }

        // Non-retryable user/account/config errors surface immediately with clear message
        if (!parsed.retryable) {
          throw new TelegramAuthError(parsed.message, {
            code: parsed.code,
            suggestQr: parsed.code === 'PHONE_NUMBER_FLOOD' || parsed.code === 'SEND_CODE_UNAVAILABLE',
          });
        }

        console.warn(`[TeleMount] Telegram SendCode transient failure (${transport}, DC ${currentDc}): ${parsed.code}`);
        transientAttempts += 1;
        if (transientAttempts < 2) {
          await sleepMs(1200);
        }
      }
    }
  }

  throw new TelegramAuthError(
    lastParsedError?.message ||
      'Unable to reach Telegram servers to send a verification code. Try QR Code Login or retry in a moment.',
    { code: lastParsedError?.code || 'TELEGRAM_UNREACHABLE', suggestQr: true }
  );
}

function encodeQrLoginUrl(token: Buffer): string {
  return `tg://login?token=${token.toString('base64url')}`;
}

async function importQrTokenOnTargetDc(
  cfg: { apiId: number; apiHash: string },
  targetDcId: number,
  token: Buffer,
  preferredTransport: TelegramTransport
): Promise<{ client: TelegramClient; transport: TelegramTransport; result: Api.auth.TypeLoginToken }> {
  const transports: TelegramTransport[] =
    preferredTransport === 'tcp443' ? ['tcp443', 'wss'] : ['wss', 'tcp443'];
  let lastErr: unknown = null;

  for (const transport of transports) {
    let migratedClient: TelegramClient | null = null;
    try {
      migratedClient = createTelegramClient(cfg, { dcId: targetDcId, transport, forAuth: true });
      await migratedClient.connect();
      const result = await sendRawMtprotoRequest<Api.auth.TypeLoginToken>(
        migratedClient,
        new Api.auth.ImportLoginToken({ token })
      );
      return { client: migratedClient, transport, result };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('SESSION_PASSWORD_NEEDED') && migratedClient) {
        // Keep migratedClient alive so user can complete 2FA password check on the migrated DC
        throw Object.assign(new Error('SESSION_PASSWORD_NEEDED'), { migratedClient, transport });
      }
      await destroyClientSafely(migratedClient);
      lastErr = err;
      const parsed = parseTelegramAuthError(err);
      if (!parsed.retryable) {
        throw err;
      }
    }
  }
  throw lastErr ?? new Error(`Unable to connect to Telegram DC ${targetDcId} to complete QR login.`);
}

async function advanceQrLoginState(qr: PendingQrLogin): Promise<void> {
  if (qr.authorizedSession || qr.needsPassword || qr.error) return;
  const cfg = getTelegramEnvConfig();
  if (!cfg) {
    qr.error = 'Telegram API credentials are not configured on the server.';
    return;
  }

  qr.lastCheckedAt = Date.now();

  try {
    const res = await sendRawMtprotoRequest<Api.auth.TypeLoginToken>(
      qr.client,
      new Api.auth.ExportLoginToken({
        apiId: cfg.apiId,
        apiHash: cfg.apiHash,
        exceptIds: [],
      })
    );

    if (res instanceof Api.auth.LoginToken) {
      qr.qrUrl = encodeQrLoginUrl(Buffer.from(res.token));
      qr.expires = res.expires;
      qr.updateReceived = false;
      return;
    }

    if (res instanceof Api.auth.LoginTokenSuccess) {
      qr.authorizedSession = await finalizeAuthorizedSession(qr.client, { transport: qr.transport });
      return;
    }

    if (res instanceof Api.auth.LoginTokenMigrateTo) {
      const oldClient = qr.client;
      try {
        const { client: migratedClient, transport, result: migrated } = await importQrTokenOnTargetDc(
          cfg,
          res.dcId,
          Buffer.from(res.token),
          qr.transport
        );
        qr.client = migratedClient;
        qr.transport = transport;
        qr.dcId = res.dcId;
        await destroyClientSafely(oldClient);

        if (migrated instanceof Api.auth.LoginTokenSuccess) {
          qr.authorizedSession = await finalizeAuthorizedSession(migratedClient, { transport });
          return;
        }
        qr.error = 'Unexpected response while migrating Telegram QR session.';
      } catch (migErr: unknown) {
        if (
          typeof migErr === 'object' &&
          migErr !== null &&
          'migratedClient' in migErr &&
          migErr instanceof Error &&
          migErr.message.includes('SESSION_PASSWORD_NEEDED')
        ) {
          const payload = migErr as unknown as { migratedClient: TelegramClient; transport: TelegramTransport };
          qr.client = payload.migratedClient;
          qr.transport = payload.transport;
          qr.dcId = res.dcId;
          qr.needsPassword = true;
          qr.updateReceived = false;
          await destroyClientSafely(oldClient);
          return;
        }
        throw migErr;
      }
    }
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('SESSION_PASSWORD_NEEDED')) {
      qr.needsPassword = true;
      qr.updateReceived = false;
      return;
    }
    const parsed = parseTelegramAuthError(err);
    console.warn(`[TeleMount] QR auth check failed (DC ${qr.dcId}, ${qr.transport}):`, parsed.code, msg);
    qr.error = parsed.message;
  }
}

export async function startQrLogin(): Promise<{
  qrFlowId: string;
  qrUrl: string;
  expires: number;
}> {
  cleanupExpiredPendingLogins();
  const cfg = getTelegramEnvConfig();
  if (!cfg) {
    throw new Error('TELEGRAM_NOT_CONFIGURED');
  }

  // Prefer TLS WebSocket (wss://*.web.telegram.org:443) first for Cloud Run reliability
  const transports: TelegramTransport[] = ['wss', 'tcp443'];
  let currentDc = 4;
  let lastError: string | null = null;

  for (const transport of transports) {
    const visitedDcs = new Set<number>();
    let attempts = 0;

    while (attempts < 2) {
      let client: TelegramClient | null = null;
      try {
        client = createTelegramClient(cfg, { dcId: currentDc, transport, forAuth: true });
        await client.connect();

        const res = await sendRawMtprotoRequest<Api.auth.TypeLoginToken>(
          client,
          new Api.auth.ExportLoginToken({
            apiId: cfg.apiId,
            apiHash: cfg.apiHash,
            exceptIds: [],
          })
        );

        if (!(res instanceof Api.auth.LoginToken)) {
          await destroyClientSafely(client);
          throw new Error('Telegram did not return a QR login token.');
        }

        const qrFlowId = crypto.randomBytes(24).toString('hex');
        const qrRecord: PendingQrLogin = {
          qrFlowId,
          client,
          transport,
          dcId: currentDc,
          qrUrl: encodeQrLoginUrl(Buffer.from(res.token)),
          expires: res.expires,
          createdAt: Date.now(),
          lastCheckedAt: Date.now(),
          updateReceived: false,
          needsPassword: false,
          inFlightCheck: null,
          authorizedSession: null,
          error: null,
        };

        client.addEventHandler((update: unknown) => {
          if (update instanceof Api.UpdateLoginToken) {
            qrRecord.updateReceived = true;
            if (!qrRecord.inFlightCheck) {
              qrRecord.inFlightCheck = advanceQrLoginState(qrRecord).finally(() => {
                qrRecord.inFlightCheck = null;
              });
            }
          }
        });

        pendingQrLogins.set(qrFlowId, qrRecord);
        return {
          qrFlowId,
          qrUrl: qrRecord.qrUrl,
          expires: qrRecord.expires,
        };
      } catch (err: unknown) {
        await destroyClientSafely(client);
        const parsed = parseTelegramAuthError(err);
        lastError = parsed.message;
        console.warn(
          `[TeleMount] QR start failed (${transport}, DC ${currentDc}):`,
          parsed.code,
          err instanceof Error ? err.message : String(err)
        );

        if (parsed.migrateDc && !visitedDcs.has(parsed.migrateDc)) {
          visitedDcs.add(currentDc);
          currentDc = parsed.migrateDc;
          continue;
        }

        if (!parsed.retryable) {
          throw new TelegramAuthError(parsed.message, { code: parsed.code });
        }

        attempts += 1;
        if (attempts < 2) {
          await sleepMs(1000);
        }
      }
    }
  }

  throw new Error(lastError || 'Unable to generate Telegram QR login code. Please try again.');
}

export async function pollQrLogin(qrFlowId: string): Promise<
  | { status: 'pending'; qrUrl: string; expires: number }
  | { status: 'needs_password' }
  | {
      status: 'authorized';
      token: string;
      account: TelegramAccountInfo;
      items: DriveItem[];
      lastSyncedAt: string;
    }
  | { status: 'expired'; error: string }
> {
  cleanupExpiredPendingLogins();
  const qr = pendingQrLogins.get(qrFlowId);
  if (!qr) {
    return { status: 'expired', error: 'QR login session expired. Generate a new QR code.' };
  }

  if (qr.inFlightCheck) {
    await qr.inFlightCheck;
  }

  const nowMs = Date.now();
  const nowSec = Math.floor(nowMs / 1000);
  const periodicCheckDue = nowMs - qr.lastCheckedAt >= 6000;
  if (
    !qr.authorizedSession &&
    !qr.needsPassword &&
    !qr.error &&
    (qr.updateReceived || nowSec >= qr.expires - 3 || periodicCheckDue)
  ) {
    qr.inFlightCheck = advanceQrLoginState(qr).finally(() => {
      qr.inFlightCheck = null;
    });
    await qr.inFlightCheck;
  }

  if (qr.authorizedSession) {
    const session = qr.authorizedSession;
    pendingQrLogins.delete(qrFlowId);
    return {
      status: 'authorized',
      token: session.token,
      account: session.account,
      items: session.index.items,
      lastSyncedAt: session.lastSyncedAt,
    };
  }

  if (qr.needsPassword) {
    return { status: 'needs_password' };
  }

  if (qr.error) {
    const errMsg = qr.error;
    pendingQrLogins.delete(qrFlowId);
    await destroyClientSafely(qr.client);
    return { status: 'expired', error: errMsg };
  }

  return {
    status: 'pending',
    qrUrl: qr.qrUrl,
    expires: qr.expires,
  };
}

export async function verifyQrPassword(
  qrFlowId: string,
  password: string
): Promise<{
  token: string;
  account: TelegramAccountInfo;
  items: DriveItem[];
  lastSyncedAt: string;
}> {
  cleanupExpiredPendingLogins();
  const cfg = getTelegramEnvConfig();
  if (!cfg) {
    throw new Error('TELEGRAM_NOT_CONFIGURED');
  }
  const qr = pendingQrLogins.get(qrFlowId);
  if (!qr) {
    throw new Error('QR login session expired. Please scan a new QR code.');
  }
  if (!password.trim()) {
    throw new Error('Enter your Telegram two-step verification (2FA) password.');
  }

  try {
    await qr.client.signInWithPassword(
      { apiId: cfg.apiId, apiHash: cfg.apiHash },
      {
        password: async () => password,
        onError: (err) => {
          throw err;
        },
      }
    );
  } catch (err: unknown) {
    const parsed = parseTelegramAuthError(err);
    throw new Error(parsed.message);
  }

  pendingQrLogins.delete(qrFlowId);
  const session = await finalizeAuthorizedSession(qr.client, { transport: qr.transport });
  return {
    token: session.token,
    account: session.account,
    items: session.index.items,
    lastSyncedAt: session.lastSyncedAt,
  };
}

export async function cancelQrLogin(qrFlowId: string): Promise<void> {
  const qr = pendingQrLogins.get(qrFlowId);
  if (!qr) return;
  pendingQrLogins.delete(qrFlowId);
  if (!qr.authorizedSession) {
    await destroyClientSafely(qr.client);
  }
}

export async function verifyPhoneLogin(
  authFlowId: string,
  rawCode: string,
  password?: string
): Promise<
  | { requiresPassword: true }
  | {
      requiresPassword: false;
      token: string;
      account: TelegramAccountInfo;
      items: DriveItem[];
      lastSyncedAt: string;
    }
> {
  cleanupExpiredPendingLogins();
  const cfg = getTelegramEnvConfig();
  if (!cfg) {
    throw new Error('TELEGRAM_NOT_CONFIGURED');
  }

  const pending = pendingLogins.get(authFlowId);
  if (!pending) {
    throw new Error('Verification session expired. Please request a new login code.');
  }

  const code = rawCode.replace(/\s+/g, '');
  const { client, phoneNumber, phoneCodeHash } = pending;

  if (password && password.length > 0) {
    try {
      await client.signInWithPassword(
        { apiId: cfg.apiId, apiHash: cfg.apiHash },
        {
          password: async () => password,
          onError: (err) => {
            throw err;
          },
        }
      );
    } catch (err: unknown) {
      const parsed = parseTelegramAuthError(err);
      throw new Error(parsed.message);
    }
  } else {
    if (!/^\d{4,8}$/.test(code)) {
      throw new Error('Enter the numeric verification code sent to your Telegram app.');
    }
    try {
      await client.invoke(
        new Api.auth.SignIn({
          phoneNumber,
          phoneCodeHash,
          phoneCode: code,
        })
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('SESSION_PASSWORD_NEEDED')) {
        return { requiresPassword: true };
      }
      const parsed = parseTelegramAuthError(err);
      if (parsed.code === 'PHONE_CODE_EXPIRED') {
        pendingLogins.delete(authFlowId);
        await destroyClientSafely(client);
      }
      throw new Error(parsed.message);
    }
  }

  pendingLogins.delete(authFlowId);
  const session = await finalizeAuthorizedSession(client, { fallbackPhone: phoneNumber });

  return {
    requiresPassword: false,
    token: session.token,
    account: session.account,
    items: session.index.items,
    lastSyncedAt: session.lastSyncedAt,
  };
}

export function getSessionByToken(token: string | undefined): ActiveSession | null {
  if (!token) return null;
  return activeSessions.get(token) ?? null;
}

export async function restoreSessionByToken(token: string | undefined): Promise<ActiveSession | null> {
  if (!token) return null;
  const existing = activeSessions.get(token);
  if (existing) return existing;

  const inflight = sessionRestorePromises.get(token);
  if (inflight) return inflight;

  const restorePromise = (async () => {
    const cfg = getTelegramEnvConfig();
    if (!cfg) return null;
    const saved = readPersistedSessions()[token];
    if (!saved || !saved.sessionString) return null;

    const preferredTransport: TelegramTransport = saved.transport || 'wss';
    const transportsToTry: TelegramTransport[] =
      preferredTransport === 'wss' ? ['wss', 'tcp443'] : ['tcp443', 'wss'];

    for (const transport of transportsToTry) {
      let client: TelegramClient | null = null;
      try {
        client = createTelegramClient(cfg, {
          transport,
          sessionString: saved.sessionString,
        });
        await withTimeout(client.connect(), 8000, `Telegram restore connect (${transport})`);
        const authorized = await withTimeout(client.isUserAuthorized(), 6000, 'Telegram auth check');
        if (!authorized) {
          await destroyClientSafely(client);
          removePersistedSessionRecord(token);
          return null;
        }
        return await finalizeAuthorizedSession(client, {
          transport,
          existingToken: saved.token,
          existingWebdavUser: saved.webdavUser,
          existingWebdavPass: saved.webdavPass,
          fastRestore: true,
        });
      } catch (err: unknown) {
        console.warn(
          `[TeleMount] Session restore attempt (${transport}) failed:`,
          err instanceof Error ? err.message : String(err)
        );
        await destroyClientSafely(client);
      }
    }
    return null;
  })().finally(() => {
    sessionRestorePromises.delete(token);
  });

  sessionRestorePromises.set(token, restorePromise);
  return restorePromise;
}

export function getSessionByWebDavCredentials(username: string, password: string): ActiveSession | null {
  const userBuf = Buffer.from(username, 'utf8');
  const passBuf = Buffer.from(password, 'utf8');
  for (const session of activeSessions.values()) {
    const expectedUser = Buffer.from(session.webdavUser, 'utf8');
    const expectedPass = Buffer.from(session.webdavPass, 'utf8');
    if (
      userBuf.length === expectedUser.length &&
      passBuf.length === expectedPass.length &&
      crypto.timingSafeEqual(userBuf, expectedUser) &&
      crypto.timingSafeEqual(passBuf, expectedPass)
    ) {
      return session;
    }
  }
  return null;
}

export async function restoreSessionByWebDavCredentials(
  username: string,
  password: string
): Promise<ActiveSession | null> {
  const inMemory = getSessionByWebDavCredentials(username, password);
  if (inMemory) return inMemory;

  const userBuf = Buffer.from(username, 'utf8');
  const passBuf = Buffer.from(password, 'utf8');
  const persisted = readPersistedSessions();
  for (const rec of Object.values(persisted)) {
    const expectedUser = Buffer.from(rec.webdavUser || '', 'utf8');
    const expectedPass = Buffer.from(rec.webdavPass || '', 'utf8');
    if (
      userBuf.length === expectedUser.length &&
      passBuf.length === expectedPass.length &&
      crypto.timingSafeEqual(userBuf, expectedUser) &&
      crypto.timingSafeEqual(passBuf, expectedPass)
    ) {
      return await restoreSessionByToken(rec.token);
    }
  }
  return null;
}

export function getWebDavMountInfo(session: ActiveSession, baseUrl: string): WebDavMountInfo {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const url = `${cleanBase}/webdav`;
  const mountPoint = '~/TeleMount';
  const parsed = new URL(url);
  const safeHost = parsed.host.replace(/[^a-zA-Z0-9.\-:]/g, '');
  const authUrl = `${parsed.protocol}//${encodeURIComponent(session.webdavUser)}:${encodeURIComponent(session.webdavPass)}@${safeHost}/webdav`;
  const isPrivatePreviewHost = /^ais-dev-.*\.run\.app$/i.test(parsed.hostname);
  const terminalCommand = `mkdir -p "$HOME/TeleMount" && mount_webdav -v "TeleMount" '${authUrl}' "$HOME/TeleMount" && open "$HOME/TeleMount"`;
  return {
    url,
    username: session.webdavUser,
    password: session.webdavPass,
    mountPoint,
    terminalCommand,
    isPrivatePreviewHost,
  };
}

export async function logoutSession(token: string): Promise<void> {
  const session = activeSessions.get(token);
  activeSessions.delete(token);
  removePersistedSessionRecord(token);
  if (!session) return;
  await destroyClientSafely(session.client);
}

async function resolveOrCreateStorageChannel(
  client: TelegramClient
): Promise<{ storageEntity: Api.TypeEntityLike; storageChannelId: string | null; storageTitle: string }> {
  try {
    const dialogs = await client.getDialogs({ limit: 100 });
    for (const dialog of dialogs) {
      if (dialog.title === DRIVE_CHANNEL_TITLE && dialog.entity) {
        const channelId = 'id' in dialog.entity && dialog.entity.id ? String(dialog.entity.id) : null;
        return { storageEntity: dialog.entity, storageChannelId: channelId, storageTitle: DRIVE_CHANNEL_TITLE };
      }
    }

    const created = await client.invoke(
      new Api.channels.CreateChannel({
        title: DRIVE_CHANNEL_TITLE,
        about: 'TeleMount Cloud Drive files and folder index',
        broadcast: true,
      })
    );

    if ('chats' in created && Array.isArray(created.chats) && created.chats.length > 0) {
      const chat = created.chats[0];
      const channelId = 'id' in chat && chat.id ? String(chat.id) : null;
      return { storageEntity: chat, storageChannelId: channelId, storageTitle: DRIVE_CHANNEL_TITLE };
    }
  } catch {
    // Fall back to Saved Messages if channel creation is restricted on the account.
  }

  return { storageEntity: 'me', storageChannelId: 'me', storageTitle: 'Saved Messages' };
}

function extensionFromMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('gif')) return 'gif';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('quicktime')) return 'mov';
  if (lower.includes('webm')) return 'webm';
  if (lower.includes('mpeg')) return 'mp3';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('pdf')) return 'pdf';
  if (lower.includes('zip')) return 'zip';
  return 'bin';
}

function extractMediaMetadata(msg: Api.Message): { name: string; size: number; mimeType: string } | null {
  if (!msg.media) return null;

  if (msg.media instanceof Api.MessageMediaDocument) {
    const doc = msg.media.document;
    if (!doc || !(doc instanceof Api.Document)) return null;

    let filename = '';
    for (const attr of doc.attributes) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        filename = attr.fileName;
        break;
      }
    }

    const mimeType = doc.mimeType || (filename ? guessMimeType(filename) : 'application/octet-stream');
    if (!filename) {
      const ext = extensionFromMime(mimeType);
      filename = `telegram-file-${msg.id}.${ext}`;
    }

    return {
      name: sanitizeItemName(filename),
      size: Number(doc.size ?? 0),
      mimeType,
    };
  }

  if (msg.media instanceof Api.MessageMediaPhoto) {
    const photo = msg.media.photo;
    if (!photo || !(photo instanceof Api.Photo)) return null;

    let size = 0;
    for (const s of photo.sizes) {
      if (s instanceof Api.PhotoSize && typeof s.size === 'number') {
        size = Math.max(size, s.size);
      } else if (s instanceof Api.PhotoSizeProgressive && Array.isArray(s.sizes) && s.sizes.length > 0) {
        size = Math.max(size, s.sizes[s.sizes.length - 1]);
      }
    }

    return {
      name: sanitizeItemName(`Photo-${msg.id}.jpg`),
      size,
      mimeType: 'image/jpeg',
    };
  }

  return null;
}

function resolveChatEntity(session: ActiveSession, chatId?: string): Api.TypeEntityLike {
  if (!chatId) return session.storageEntity;
  if (chatId === 'me') return 'me';
  return session.chatEntities.get(chatId) ?? session.storageEntity;
}

function resolveFolderChatContext(
  session: ActiveSession,
  parentId: string | null
): { entity: Api.TypeEntityLike; chatId?: string; sourceKind: 'drive' | 'saved_messages' | 'private_channel' } {
  let cursor = parentId;
  const visited = new Set<string>();
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor);
    const folder = session.index.items.find((entry) => entry.id === cursor && entry.type === 'folder');
    if (!folder) break;
    if (folder.telegramChatId) {
      return {
        entity: resolveChatEntity(session, folder.telegramChatId),
        chatId: folder.telegramChatId,
        sourceKind: folder.sourceKind ?? (folder.telegramChatId === 'me' ? 'saved_messages' : 'private_channel'),
      };
    }
    cursor = folder.parentId;
  }
  return { entity: session.storageEntity, chatId: undefined, sourceKind: 'drive' };
}

function isProtectedSourceFolderId(itemId: string): boolean {
  return (
    itemId === 'tg-folder:saved-messages' ||
    itemId === 'tg-folder:private-channels' ||
    itemId.startsWith('tg-folder:channel:')
  );
}

async function scanChatIntoFolder(
  session: ActiveSession,
  entity: Api.TypeEntityLike,
  chatId: string,
  folderId: string,
  sourceKind: 'saved_messages' | 'private_channel',
  knownCompositeKeys: Set<string>,
  limit = 150
): Promise<boolean> {
  let discovered = false;
  try {
    const msgs = await withTimeout(session.client.getMessages(entity, { limit }), 8000, 'Telegram channel scan');
    for (const msg of msgs) {
      if (msg.message && msg.message.includes(INDEX_CAPTION_TAG)) continue;
      const key = `${chatId}:${msg.id}`;
      if (knownCompositeKeys.has(key)) continue;

      const meta = extractMediaMetadata(msg);
      if (!meta) continue;

      const msgDate = msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString();
      session.index.items.push({
        id: crypto.randomUUID(),
        name: meta.name,
        type: 'file',
        parentId: folderId,
        size: meta.size,
        mimeType: meta.mimeType,
        createdAt: msgDate,
        updatedAt: msgDate,
        starred: false,
        trashed: false,
        telegramMessageId: msg.id,
        telegramChatId: chatId,
        sourceKind,
        revision: 1,
        origin: 'telegram',
      });
      knownCompositeKeys.add(key);
      discovered = true;
    }
  } catch {
    // Gracefully skip chats with restricted history access.
  }
  return discovered;
}

export async function loadAndReconcileIndex(session: ActiveSession): Promise<DriveItem[]> {
  const messages = await session.client.getMessages(session.storageEntity, { limit: 150 });
  let latestIndexMsg: Api.Message | null = null;

  for (const msg of messages) {
    if (msg.message && msg.message.includes(INDEX_CAPTION_TAG)) {
      latestIndexMsg = msg;
      break;
    }
  }

  let parsedIndex: DriveIndex | null = null;
  if (latestIndexMsg) {
    session.indexMessageId = latestIndexMsg.id;
    try {
      const downloaded = await session.client.downloadMedia(latestIndexMsg, {});
      if (downloaded) {
        const text = Buffer.isBuffer(downloaded)
          ? downloaded.toString('utf8')
          : String(downloaded);
        const raw = JSON.parse(text) as DriveIndex;
        if (raw && Array.isArray(raw.items)) {
          parsedIndex = raw;
        }
      }
    } catch {
      parsedIndex = null;
    }
  }

  // Check local mirror cache in case a deferred sync is newer than Telegram's last persisted index
  const localMirror = readLocalIndexMirror(session.account.id);
  if (localMirror) {
    const remoteTs = parsedIndex ? Date.parse(parsedIndex.updatedAt || '') || 0 : 0;
    const localTs = Date.parse(localMirror.updatedAt || '') || 0;
    if (!parsedIndex || localTs > remoteTs) {
      parsedIndex = localMirror;
    }
  }

  if (parsedIndex) {
    session.index = parsedIndex;
  } else {
    const now = new Date().toISOString();
    session.index = {
      version: 1,
      updatedAt: now,
      items: [
        {
          id: crypto.randomUUID(),
          name: 'Documents',
          type: 'folder',
          parentId: null,
          size: 0,
          mimeType: 'inode/directory',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
          sourceKind: 'drive',
          origin: 'telegram',
        },
        {
          id: crypto.randomUUID(),
          name: 'Media',
          type: 'folder',
          parentId: null,
          size: 0,
          mimeType: 'inode/directory',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
          sourceKind: 'drive',
          origin: 'telegram',
        },
      ],
    };
  }

  // Track known Telegram messages using composite chatId:messageId key (including multi-part chunks)
  const knownCompositeKeys = new Set<string>();
  for (const item of session.index.items) {
    const chatKey = item.telegramChatId || '__storage__';
    if (typeof item.telegramMessageId === 'number') {
      knownCompositeKeys.add(`${chatKey}:${item.telegramMessageId}`);
    }
    for (const part of item.parts ?? []) {
      knownCompositeKeys.add(`${chatKey}:${part.messageId}`);
    }
  }

  let discoveredNew = false;

  // 1. Discover files dropped directly into the primary TeleMount Drive channel
  for (const msg of messages) {
    if (msg.message && msg.message.includes(INDEX_CAPTION_TAG)) continue;
    const key = `__storage__:${msg.id}`;
    if (knownCompositeKeys.has(key)) continue;

    const meta = extractMediaMetadata(msg);
    if (!meta) continue;

    const msgDate = msg.date ? new Date(msg.date * 1000).toISOString() : new Date().toISOString();
    session.index.items.push({
      id: crypto.randomUUID(),
      name: meta.name,
      type: 'file',
      parentId: null,
      size: meta.size,
      mimeType: meta.mimeType,
      createdAt: msgDate,
      updatedAt: msgDate,
      starred: false,
      trashed: false,
      telegramMessageId: msg.id,
      sourceKind: 'drive',
      revision: 1,
      origin: 'telegram',
    });
    knownCompositeKeys.add(key);
    discoveredNew = true;
  }

  const now = new Date().toISOString();

  // 2. Sync "Saved Messages" into its own folder structure (when not already the primary storage channel)
  session.chatEntities.set('me', 'me');
  if (session.storageEntity !== 'me') {
    const savedFolderId = 'tg-folder:saved-messages';
    let savedFolder = session.index.items.find((entry) => entry.id === savedFolderId);
    if (!savedFolder) {
      savedFolder = {
        id: savedFolderId,
        name: 'Saved Messages',
        type: 'folder',
        parentId: null,
        size: 0,
        mimeType: 'inode/directory',
        createdAt: now,
        updatedAt: now,
        starred: false,
        trashed: false,
        telegramChatId: 'me',
        sourceKind: 'saved_messages',
        origin: 'telegram',
      };
      session.index.items.push(savedFolder);
      discoveredNew = true;
    } else {
      savedFolder.trashed = false;
      savedFolder.telegramChatId = 'me';
      savedFolder.sourceKind = 'saved_messages';
    }

    const foundSaved = await scanChatIntoFolder(
      session,
      'me',
      'me',
      savedFolderId,
      'saved_messages',
      knownCompositeKeys,
      150
    );
    if (foundSaved) discoveredNew = true;
  }

  // 3. Discover existing Private Channels and map each one into "Private Channels / <Channel Name>"
  try {
    const dialogs = await session.client.getDialogs({ limit: 150 });
    const privateChannelDialogs = dialogs.filter((dialog) => {
      const entity = dialog.entity;
      if (!entity || !(entity instanceof Api.Channel)) return false;
      const channelId = String(entity.id);
      if (session.storageChannelId && channelId === session.storageChannelId) return false;
      if (dialog.title === DRIVE_CHANNEL_TITLE) return false;
      const hasPublicUsername =
        Boolean(entity.username) || (Array.isArray(entity.usernames) && entity.usernames.length > 0);
      return !hasPublicUsername;
    });

    if (privateChannelDialogs.length > 0) {
      const privateRootId = 'tg-folder:private-channels';
      let privateRoot = session.index.items.find((entry) => entry.id === privateRootId);
      if (!privateRoot) {
        privateRoot = {
          id: privateRootId,
          name: 'Private Channels',
          type: 'folder',
          parentId: null,
          size: 0,
          mimeType: 'inode/directory',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
          sourceKind: 'private_channel',
          origin: 'telegram',
        };
        session.index.items.push(privateRoot);
        discoveredNew = true;
      } else {
        privateRoot.trashed = false;
        privateRoot.sourceKind = 'private_channel';
      }

      for (const dialog of privateChannelDialogs) {
        const entity = dialog.entity as Api.Channel;
        const channelId = String(entity.id);
        session.chatEntities.set(channelId, entity);

        const channelFolderId = `tg-folder:channel:${channelId}`;
        const channelTitle = sanitizeItemName(dialog.title || `Channel ${channelId}`);
        let channelFolder = session.index.items.find((entry) => entry.id === channelFolderId);

        if (!channelFolder) {
          channelFolder = {
            id: channelFolderId,
            name: channelTitle,
            type: 'folder',
            parentId: privateRootId,
            size: 0,
            mimeType: 'inode/directory',
            createdAt: now,
            updatedAt: now,
            starred: false,
            trashed: false,
            telegramChatId: channelId,
            sourceKind: 'private_channel',
            origin: 'telegram',
          };
          session.index.items.push(channelFolder);
          discoveredNew = true;
        } else {
          channelFolder.trashed = false;
          channelFolder.telegramChatId = channelId;
          channelFolder.sourceKind = 'private_channel';
          if (channelFolder.name !== channelTitle) {
            channelFolder.name = channelTitle;
            discoveredNew = true;
          }
        }

        const foundChannelFiles = await scanChatIntoFolder(
          session,
          entity,
          channelId,
          channelFolderId,
          'private_channel',
          knownCompositeKeys,
          120
        );
        if (foundChannelFiles) discoveredNew = true;
      }
    }
  } catch {
    // Non-fatal if dialog listing is temporarily rate-limited.
  }

  if (!parsedIndex || discoveredNew) {
    await persistIndexToTelegram(session);
  }

  session.lastSyncedAt = new Date().toISOString();
  return session.index.items;
}

const sessionPersistQueues = new Map<string, Promise<void>>();
const deferredPersistTimers = new Map<string, ReturnType<typeof setTimeout>>();

function getLocalIndexMirrorPath(accountId: string): string {
  const safeId = String(accountId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.resolve(DATA_STORE_DIR, `index-mirror-${safeId}.json`);
}

function writeLocalIndexMirror(accountId: string, index: DriveIndex): void {
  try {
    const filePath = getLocalIndexMirrorPath(accountId);
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(index, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Non-fatal if local mirror directory is temporarily read-only.
  }
}

function readLocalIndexMirror(accountId: string): DriveIndex | null {
  try {
    const filePath = getLocalIndexMirrorPath(accountId);
    if (!fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as DriveIndex;
    if (raw && Array.isArray(raw.items)) {
      return raw;
    }
    return null;
  } catch {
    return null;
  }
}

async function flushIndexOnceToTelegram(session: ActiveSession): Promise<void> {
  if (!session.client.connected) {
    await session.client.connect().catch(() => undefined);
  }
  const payload = Buffer.from(JSON.stringify(session.index, null, 2), 'utf8');
  const file = new CustomFile(INDEX_FILENAME, payload.length, '', payload);

  const previousIndexId = session.indexMessageId;
  const sent = await session.client.sendFile(session.storageEntity, {
    file,
    caption: `${INDEX_CAPTION_TAG} · ${session.index.items.length} items · ${session.index.updatedAt}`,
    forceDocument: true,
  });

  session.indexMessageId = sent.id;

  try {
    await session.client.pinMessage(session.storageEntity, sent.id, { notify: false });
  } catch {
    // Pinning is optional on Saved Messages or restricted chats.
  }

  if (previousIndexId && previousIndexId !== sent.id) {
    await session.client.deleteMessages(session.storageEntity, [previousIndexId], { revoke: true }).catch(() => undefined);
  }
  session.lastSyncedAt = new Date().toISOString();
}

function scheduleDeferredIndexSync(session: ActiveSession, delayMs = 8000): void {
  const existing = deferredPersistTimers.get(session.token);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    deferredPersistTimers.delete(session.token);
    if (!activeSessions.has(session.token)) return;
    void persistIndexToTelegram(session).catch(() => undefined);
  }, delayMs);
  deferredPersistTimers.set(session.token, timer);
}

export async function persistIndexToTelegram(session: ActiveSession): Promise<void> {
  session.index.updatedAt = new Date().toISOString();
  session.lastSyncedAt = session.index.updatedAt;
  writeLocalIndexMirror(session.account.id, session.index);

  const previousTask = sessionPersistQueues.get(session.token) ?? Promise.resolve();
  const nextTask = previousTask
    .catch(() => undefined)
    .then(async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await flushIndexOnceToTelegram(session);
          return;
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt === 0 && !/FLOOD_WAIT/i.test(msg)) {
            await new Promise((r) => setTimeout(r, 600));
            continue;
          }
          // Local mirror already saved the mutation safely; retry Telegram sync in background so UI operations never fail transiently
          console.warn('[TeleMount] Deferred Telegram index sync after transient error:', msg);
          const floodMatch = /FLOOD_WAIT_(\d+)/i.exec(msg);
          const retryMs = floodMatch ? Math.min(Number(floodMatch[1]) * 1000 + 1000, 60000) : 8000;
          scheduleDeferredIndexSync(session, retryMs);
          return;
        }
      }
    });

  sessionPersistQueues.set(session.token, nextTask);
  try {
    await nextTask;
  } finally {
    if (sessionPersistQueues.get(session.token) === nextTask) {
      sessionPersistQueues.delete(session.token);
    }
  }
}

export async function createFolder(
  session: ActiveSession,
  rawName: string,
  parentId: string | null
): Promise<DriveItem> {
  const name = sanitizeItemName(rawName);
  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const now = new Date().toISOString();
  const folder: DriveItem = {
    id: crypto.randomUUID(),
    name,
    type: 'folder',
    parentId,
    size: 0,
    mimeType: 'inode/directory',
    createdAt: now,
    updatedAt: now,
    starred: false,
    trashed: false,
    origin: 'telegram',
  };

  session.index.items.push(folder);
  await persistIndexToTelegram(session);
  return folder;
}

async function registerUploadedTelegramMessage(
  session: ActiveSession,
  name: string,
  size: number,
  mimeType: string,
  parentId: string | null,
  sentMessageId: number,
  telegramChatId: string | undefined,
  sourceKind: 'drive' | 'saved_messages' | 'private_channel',
  existingItemId?: string,
  parts?: DriveFilePart[]
): Promise<DriveItem> {
  const now = new Date().toISOString();
  const existing = existingItemId
    ? session.index.items.find((item) => item.id === existingItemId && item.type === 'file')
    : session.index.items.find(
        (item) =>
          item.type === 'file' &&
          !item.trashed &&
          item.parentId === parentId &&
          item.name.toLowerCase() === name.toLowerCase()
      );

  if (existing) {
    const oldEntity = resolveChatEntity(session, existing.telegramChatId);
    const newMsgIds = new Set<number>([sentMessageId, ...(parts ?? []).map((p) => p.messageId)]);
    const oldMsgIds = new Set<number>();
    if (typeof existing.telegramMessageId === 'number') oldMsgIds.add(existing.telegramMessageId);
    for (const part of existing.parts ?? []) {
      oldMsgIds.add(part.messageId);
    }
    const staleIds = Array.from(oldMsgIds).filter((id) => !newMsgIds.has(id));

    existing.name = name;
    existing.size = size;
    existing.mimeType = mimeType;
    existing.updatedAt = now;
    existing.telegramMessageId = sentMessageId;
    existing.telegramChatId = telegramChatId;
    existing.parts = parts && parts.length > 1 ? parts : undefined;
    existing.sourceKind = sourceKind;
    existing.revision = (existing.revision ?? 1) + 1;

    if (staleIds.length > 0) {
      await session.client.deleteMessages(oldEntity, staleIds, { revoke: true }).catch(() => undefined);
    }

    await persistIndexToTelegram(session);
    return existing;
  }

  const newItem: DriveItem = {
    id: crypto.randomUUID(),
    name,
    type: 'file',
    parentId,
    size,
    mimeType,
    createdAt: now,
    updatedAt: now,
    starred: false,
    trashed: false,
    telegramMessageId: sentMessageId,
    telegramChatId,
    parts: parts && parts.length > 1 ? parts : undefined,
    sourceKind,
    revision: 1,
    origin: 'telegram',
  };

  session.index.items.push(newItem);
  await persistIndexToTelegram(session);
  return newItem;
}

export async function uploadFileToDrive(
  session: ActiveSession,
  rawName: string,
  buffer: Buffer,
  mimeType: string,
  parentId: string | null,
  existingItemId?: string
): Promise<DriveItem> {
  const name = sanitizeItemName(rawName);
  const resolvedMime = mimeType || guessMimeType(name);

  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const targetCtx = resolveFolderChatContext(session, parentId);
  const uploadBuffer = buffer.length > 0 ? buffer : Buffer.from(' ', 'utf8');
  const file = new CustomFile(name, uploadBuffer.length, '', uploadBuffer);

  const sent = await session.client.sendFile(targetCtx.entity, {
    file,
    caption: `TeleMount: ${name}`,
    forceDocument: true,
    workers: 4,
  });

  return registerUploadedTelegramMessage(
    session,
    name,
    buffer.length,
    resolvedMime,
    parentId,
    sent.id,
    targetCtx.chatId,
    targetCtx.sourceKind,
    existingItemId
  );
}

async function extractFileSliceToTemp(
  sourcePath: string,
  startOffset: number,
  byteLength: number
): Promise<string> {
  ensureUploadTmpDir();
  const slicePath = path.resolve(UPLOAD_TMP_DIR, `part_${crypto.randomBytes(16).toString('hex')}.bin`);
  if (!slicePath.startsWith(UPLOAD_TMP_DIR + path.sep)) {
    throw new Error('Invalid temporary part path.');
  }
  await new Promise<void>((resolve, reject) => {
    const readStream = fs.createReadStream(sourcePath, {
      start: startOffset,
      end: startOffset + byteLength - 1,
    });
    const writeStream = fs.createWriteStream(slicePath);
    readStream.on('error', reject);
    writeStream.on('error', reject);
    writeStream.on('finish', () => resolve());
    readStream.pipe(writeStream);
  });
  return slicePath;
}

export async function uploadFilePathToDrive(
  session: ActiveSession,
  rawName: string,
  stagedFilePath: string,
  fileSize: number,
  mimeType: string,
  parentId: string | null,
  onProgress?: (progress: number) => void,
  existingItemId?: string
): Promise<DriveItem> {
  const name = sanitizeItemName(rawName);
  const resolvedMime = mimeType || guessMimeType(name);

  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const targetCtx = resolveFolderChatContext(session, parentId);

  // Tele2Drive-style automatic multi-part splitting for files larger than 1.9 GiB
  if (fileSize > TELEGRAM_MAX_PART_BYTES) {
    const totalParts = Math.ceil(fileSize / TELEGRAM_MAX_PART_BYTES);
    const uploadedParts: DriveFilePart[] = [];

    for (let idx = 0; idx < totalParts; idx++) {
      const offset = idx * TELEGRAM_MAX_PART_BYTES;
      const partSize = Math.min(TELEGRAM_MAX_PART_BYTES, fileSize - offset);
      const partLabel = `${name}.part${String(idx + 1).padStart(3, '0')}`;
      const slicePath = await extractFileSliceToTemp(stagedFilePath, offset, partSize);
      try {
        const customPart = new CustomFile(partLabel, partSize, slicePath);
        const sentPart = await session.client.sendFile(targetCtx.entity, {
          file: customPart,
          caption: `TeleMount: ${name} (Part ${idx + 1}/${totalParts})`,
          forceDocument: true,
          workers: 4,
          progressCallback: (p: number) => {
            if (onProgress) {
              const combined = (offset + Math.max(0, Math.min(1, p)) * partSize) / fileSize;
              onProgress(Math.max(0, Math.min(1, combined)));
            }
          },
        });
        uploadedParts.push({
          messageId: sentPart.id,
          size: partSize,
          offset,
        });
      } finally {
        await fs.promises.unlink(slicePath).catch(() => undefined);
      }
    }

    return registerUploadedTelegramMessage(
      session,
      name,
      fileSize,
      resolvedMime,
      parentId,
      uploadedParts[0].messageId,
      targetCtx.chatId,
      targetCtx.sourceKind,
      existingItemId,
      uploadedParts
    );
  }

  let customFile: InstanceType<typeof CustomFile>;
  if (fileSize === 0) {
    const emptyBuf = Buffer.from(' ', 'utf8');
    customFile = new CustomFile(name, emptyBuf.length, '', emptyBuf);
  } else {
    customFile = new CustomFile(name, fileSize, stagedFilePath);
  }

  const sent = await session.client.sendFile(targetCtx.entity, {
    file: customFile,
    caption: `TeleMount: ${name}`,
    forceDocument: true,
    workers: 4,
    progressCallback: (progress: number) => {
      if (onProgress) onProgress(Math.max(0, Math.min(1, progress)));
    },
  });

  return registerUploadedTelegramMessage(
    session,
    name,
    fileSize,
    resolvedMime,
    parentId,
    sent.id,
    targetCtx.chatId,
    targetCtx.sourceKind,
    existingItemId
  );
}

// --- Resumable Chunked Upload Engine (Unlimited File Size, Disk-Backed) ---

export async function initResumableUpload(
  session: ActiveSession,
  params: {
    fileName: string;
    fileSize: number;
    mimeType?: string;
    parentId: string | null;
    lastModified?: number;
  }
): Promise<ResumableUploadInitResponse> {
  cleanupExpiredUploads();
  const fileName = sanitizeItemName(params.fileName);
  const fileSize = Math.max(0, Math.floor(params.fileSize));
  const mimeType = params.mimeType || guessMimeType(fileName);
  const parentId = params.parentId || null;

  if (parentId && !session.index.items.some((item) => item.id === parentId && item.type === 'folder' && !item.trashed)) {
    throw new Error('Destination folder was not found.');
  }

  const fingerprint = `${session.account.id}:${parentId ?? 'root'}:${fileName}:${fileSize}:${params.lastModified ?? 0}`;

  // Resume existing incomplete upload for this exact file if still staged on disk
  for (const existing of uploadRecords.values()) {
    if (
      existing.ownerAccountId === session.account.id &&
      existing.fingerprint === fingerprint &&
      (existing.state === 'uploading' || existing.state === 'error' || existing.state === 'syncing_telegram')
    ) {
      if (existing.state === 'syncing_telegram' || fs.existsSync(existing.filePath)) {
        if (existing.state === 'error') {
          existing.state = 'uploading';
          existing.error = undefined;
        }
        existing.updatedAt = Date.now();
        return {
          uploadId: existing.uploadId,
          uploadedBytes: existing.uploadedBytes,
          totalBytes: existing.fileSize,
          chunkSize: UPLOAD_CHUNK_SIZE,
          resumed: existing.uploadedBytes > 0,
          state: existing.state,
        };
      }
    }
  }

  const uploadId = crypto.randomBytes(24).toString('hex');
  const filePath = resolveUploadFilePath(uploadId);
  await fs.promises.writeFile(filePath, Buffer.alloc(0));

  const record: ResumableUploadRecord = {
    uploadId,
    ownerAccountId: session.account.id,
    fingerprint,
    fileName,
    fileSize,
    mimeType,
    parentId,
    filePath,
    uploadedBytes: 0,
    state: 'uploading',
    telegramProgress: 0,
    updatedAt: Date.now(),
  };

  uploadRecords.set(uploadId, record);
  return {
    uploadId,
    uploadedBytes: 0,
    totalBytes: fileSize,
    chunkSize: UPLOAD_CHUNK_SIZE,
    resumed: false,
    state: 'uploading',
  };
}

export async function writeResumableUploadChunk(
  session: ActiveSession,
  uploadId: string,
  offset: number,
  chunkBuffer: Buffer
): Promise<{ uploadedBytes: number; totalBytes: number }> {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) {
    throw new Error('Upload session not found.');
  }
  if (record.state === 'completed' || record.state === 'syncing_telegram') {
    return { uploadedBytes: record.uploadedBytes, totalBytes: record.fileSize };
  }
  if (!Number.isFinite(offset) || offset < 0 || offset > record.uploadedBytes) {
    throw new Error(`Invalid chunk offset. Expected offset <= ${record.uploadedBytes}.`);
  }
  if (offset + chunkBuffer.length > record.fileSize) {
    throw new Error('Chunk exceeds declared file size.');
  }

  const fh = await fs.promises.open(record.filePath, 'r+');
  try {
    await fh.write(chunkBuffer, 0, chunkBuffer.length, offset);
  } finally {
    await fh.close();
  }

  record.uploadedBytes = Math.max(record.uploadedBytes, offset + chunkBuffer.length);
  record.state = 'uploading';
  record.error = undefined;
  record.updatedAt = Date.now();
  return { uploadedBytes: record.uploadedBytes, totalBytes: record.fileSize };
}

export function startResumableUploadFinalize(
  session: ActiveSession,
  uploadId: string
): ResumableUploadStatusResponse {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) {
    throw new Error('Upload session not found.');
  }
  if (record.uploadedBytes < record.fileSize) {
    throw new Error(`Upload is incomplete (${record.uploadedBytes}/${record.fileSize} bytes).`);
  }

  if (record.state === 'uploading' || record.state === 'error') {
    record.state = 'syncing_telegram';
    record.error = undefined;
    record.telegramProgress = 0;
    record.updatedAt = Date.now();

    // Stream staged file from disk into Telegram MTProto asynchronously so large multi-GB files never hit HTTP timeouts
    uploadFilePathToDrive(
      session,
      record.fileName,
      record.filePath,
      record.fileSize,
      record.mimeType,
      record.parentId,
      (progress) => {
        record.telegramProgress = progress;
        record.updatedAt = Date.now();
      }
    )
      .then((item) => {
        record.item = item;
        record.telegramProgress = 1;
        record.state = 'completed';
        record.updatedAt = Date.now();
        fs.promises.unlink(record.filePath).catch(() => undefined);
      })
      .catch((err: unknown) => {
        record.state = 'error';
        record.error = err instanceof Error ? err.message : 'Telegram upload failed.';
        record.updatedAt = Date.now();
      });
  }

  return getResumableUploadStatus(session, uploadId);
}

export function getResumableUploadStatus(
  session: ActiveSession,
  uploadId: string
): ResumableUploadStatusResponse {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) {
    throw new Error('Upload session not found.');
  }
  return {
    uploadId: record.uploadId,
    fileName: record.fileName,
    uploadedBytes: record.uploadedBytes,
    totalBytes: record.fileSize,
    state: record.state,
    telegramProgress: record.telegramProgress,
    error: record.error,
    item: record.item,
    items: record.state === 'completed' ? session.index.items : undefined,
    lastSyncedAt: record.state === 'completed' ? session.lastSyncedAt : undefined,
  };
}

export async function cancelResumableUpload(session: ActiveSession, uploadId: string): Promise<void> {
  const record = uploadRecords.get(uploadId);
  if (!record || record.ownerAccountId !== session.account.id) return;
  uploadRecords.delete(uploadId);
  await fs.promises.unlink(record.filePath).catch(() => undefined);
}

// --- Full & Byte-Range Resumable Download Engine ---

async function fetchTelegramFileMessage(
  session: ActiveSession,
  itemId: string
): Promise<{ item: DriveItem; msg: Api.Message }> {
  const item = session.index.items.find((entry) => entry.id === itemId && entry.type === 'file');
  if (!item || !item.telegramMessageId) {
    throw new Error('File not found in Telegram Drive.');
  }

  const entity = resolveChatEntity(session, item.telegramChatId);
  const messages = await session.client.getMessages(entity, {
    ids: [item.telegramMessageId],
  });
  const msg = messages[0];
  if (!msg || !msg.media) {
    throw new Error('Underlying Telegram message is no longer available.');
  }
  return { item, msg };
}

async function readTelegramMessageRange(
  session: ActiveSession,
  msg: Api.Message,
  start: number,
  neededBytes: number
): Promise<Buffer> {
  const alignedOffset = Math.floor(start / 4096) * 4096;
  const skipPrefix = start - alignedOffset;

  const chunks: Buffer[] = [];
  let collected = 0;
  let skipped = 0;

  const iter = session.client.iterDownload({
    file: msg.media!,
    offset: helpers.returnBigInt(alignedOffset),
    requestSize: 512 * 1024,
  });

  for await (const rawChunk of iter) {
    let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (skipped < skipPrefix) {
      const toSkip = Math.min(chunk.length, skipPrefix - skipped);
      chunk = chunk.subarray(toSkip);
      skipped += toSkip;
    }
    if (chunk.length === 0) continue;

    const remaining = neededBytes - collected;
    if (chunk.length > remaining) {
      chunks.push(chunk.subarray(0, remaining));
      collected += remaining;
      break;
    }
    chunks.push(chunk);
    collected += chunk.length;
    if (collected >= neededBytes) break;
  }

  return Buffer.concat(chunks);
}

export async function downloadFileFromDrive(
  session: ActiveSession,
  itemId: string
): Promise<{ item: DriveItem; buffer: Buffer }> {
  const item = session.index.items.find((entry) => entry.id === itemId && entry.type === 'file');
  if (!item) {
    throw new Error('File not found in Telegram Drive.');
  }

  // Multi-part (>1.9 GiB) reassembly when requested without Range header
  if (item.parts && item.parts.length > 1) {
    const entity = resolveChatEntity(session, item.telegramChatId);
    const buffers: Buffer[] = [];
    for (const part of item.parts) {
      const msgs = await session.client.getMessages(entity, { ids: [part.messageId] });
      const partMsg = msgs[0];
      if (!partMsg || !partMsg.media) {
        throw new Error('One or more Telegram file parts are no longer available.');
      }
      const data = await session.client.downloadMedia(partMsg, {});
      if (!data) {
        throw new Error('Could not download Telegram file part.');
      }
      buffers.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    }
    return { item, buffer: Buffer.concat(buffers) };
  }

  const { msg } = await fetchTelegramFileMessage(session, itemId);
  const data = await session.client.downloadMedia(msg, {});
  if (!data) {
    throw new Error('Could not download file payload from Telegram.');
  }

  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
  if (item.size === 0 && buffer.length === 1 && buffer[0] === 0x20) {
    return { item, buffer: Buffer.alloc(0) };
  }
  return { item, buffer };
}

export async function downloadFileRangeFromDrive(
  session: ActiveSession,
  itemId: string,
  requestedStart: number,
  requestedEnd?: number
): Promise<{
  item: DriveItem;
  buffer: Buffer;
  start: number;
  end: number;
  totalSize: number;
}> {
  const item = session.index.items.find((entry) => entry.id === itemId && entry.type === 'file');
  if (!item) {
    throw new Error('File not found in Telegram Drive.');
  }

  // Seamless cross-part byte-range streaming for Tele2Drive-style >1.9 GiB chunked files
  if (item.parts && item.parts.length > 1) {
    const totalSize = item.size;
    if (totalSize === 0) {
      return { item, buffer: Buffer.alloc(0), start: 0, end: 0, totalSize: 0 };
    }
    const start = Math.max(0, Math.min(requestedStart, totalSize - 1));
    const maxChunkBytes = 4 * 1024 * 1024;
    const defaultEnd = Math.min(totalSize - 1, start + maxChunkBytes - 1);
    const end =
      typeof requestedEnd === 'number' && Number.isFinite(requestedEnd)
        ? Math.max(start, Math.min(requestedEnd, totalSize - 1, start + maxChunkBytes - 1))
        : defaultEnd;

    const entity = resolveChatEntity(session, item.telegramChatId);
    const outChunks: Buffer[] = [];
    let cursor = start;

    while (cursor <= end) {
      const part = item.parts.find((p) => cursor >= p.offset && cursor < p.offset + p.size);
      if (!part) break;
      const localStart = cursor - part.offset;
      const localEnd = Math.min(part.size - 1, end - part.offset);
      const localNeed = localEnd - localStart + 1;

      const msgs = await session.client.getMessages(entity, { ids: [part.messageId] });
      const partMsg = msgs[0];
      if (!partMsg || !partMsg.media) {
        throw new Error('Underlying Telegram file part is no longer available.');
      }
      const slice = await readTelegramMessageRange(session, partMsg, localStart, localNeed);
      if (slice.length === 0) break;
      outChunks.push(slice);
      cursor += slice.length;
    }

    const buffer = Buffer.concat(outChunks);
    return {
      item,
      buffer,
      start,
      end: start + Math.max(0, buffer.length - 1),
      totalSize,
    };
  }

  const { msg } = await fetchTelegramFileMessage(session, itemId);

  // Compressed Telegram photos are fetched cleanly via downloadMedia and sliced for range compatibility
  if (msg.media instanceof Api.MessageMediaPhoto) {
    const data = await session.client.downloadMedia(msg, {});
    const full = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
    const totalSize = full.length;
    if (totalSize === 0) {
      return { item, buffer: Buffer.alloc(0), start: 0, end: 0, totalSize: 0 };
    }
    const start = Math.max(0, Math.min(requestedStart, totalSize - 1));
    const end =
      typeof requestedEnd === 'number' && Number.isFinite(requestedEnd)
        ? Math.max(start, Math.min(requestedEnd, totalSize - 1))
        : totalSize - 1;
    const slice = full.subarray(start, end + 1);
    return { item, buffer: slice, start, end, totalSize };
  }

  let totalSize = item.size;
  if (msg.media instanceof Api.MessageMediaDocument && msg.media.document instanceof Api.Document) {
    const docSize = Number(msg.media.document.size ?? 0);
    if (docSize > 0 && item.size > 0) {
      totalSize = docSize;
    }
  }

  if (totalSize === 0) {
    return { item, buffer: Buffer.alloc(0), start: 0, end: 0, totalSize: 0 };
  }

  const start = Math.max(0, Math.min(requestedStart, totalSize - 1));
  const maxChunkBytes = 4 * 1024 * 1024; // Cap single range response at 4 MB for fast resume & streaming
  const defaultEnd = Math.min(totalSize - 1, start + maxChunkBytes - 1);
  const end =
    typeof requestedEnd === 'number' && Number.isFinite(requestedEnd)
      ? Math.max(start, Math.min(requestedEnd, totalSize - 1, start + maxChunkBytes - 1))
      : defaultEnd;

  const neededBytes = end - start + 1;
  const buffer = await readTelegramMessageRange(session, msg, start, neededBytes);
  return {
    item,
    buffer,
    start,
    end: start + Math.max(0, buffer.length - 1),
    totalSize,
  };
}

export interface StreamRangeHeadersInfo {
  item: DriveItem;
  status: 200 | 206 | 416;
  start: number;
  end: number;
  totalSize: number;
  contentLength: number;
}

function parseHttpByteRange(
  rangeHeader: string | undefined,
  totalSize: number
): { hasRange: false } | { hasRange: true; satisfiable: false } | { hasRange: true; satisfiable: true; start: number; end: number } {
  if (typeof rangeHeader !== 'string' || !rangeHeader.trim().toLowerCase().startsWith('bytes=')) {
    return { hasRange: false };
  }
  const spec = rangeHeader.trim().slice(6).split(',')[0].trim();
  if (!spec) return { hasRange: false };

  // Suffix byte range: bytes=-16384 (last N bytes, commonly used for MP4 moov atoms)
  const suffixMatch = /^-(\d+)$/.exec(spec);
  if (suffixMatch) {
    const suffixLen = Number.parseInt(suffixMatch[1], 10);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0 || totalSize <= 0) {
      return { hasRange: true, satisfiable: false };
    }
    const start = Math.max(0, totalSize - suffixLen);
    return { hasRange: true, satisfiable: true, start, end: totalSize - 1 };
  }

  // Standard byte range: bytes=start-end or bytes=start-
  const stdMatch = /^(\d+)-(\d*)$/.exec(spec);
  if (!stdMatch) {
    return { hasRange: false };
  }
  const start = Number.parseInt(stdMatch[1], 10);
  if (!Number.isFinite(start) || start < 0 || start >= totalSize) {
    return { hasRange: true, satisfiable: false };
  }
  const rawEnd = stdMatch[2] ? Number.parseInt(stdMatch[2], 10) : totalSize - 1;
  if (!Number.isFinite(rawEnd) || rawEnd < start) {
    return { hasRange: true, satisfiable: false };
  }
  const end = Math.min(rawEnd, totalSize - 1);
  return { hasRange: true, satisfiable: true, start, end };
}

async function streamTelegramMessageSlice(
  session: ActiveSession,
  msg: Api.Message,
  start: number,
  neededBytes: number,
  onChunk: (chunk: Buffer) => Promise<void>,
  isAborted: () => boolean
): Promise<number> {
  if (neededBytes <= 0 || isAborted()) return 0;

  const alignedOffset = Math.floor(start / 4096) * 4096;
  const skipPrefix = start - alignedOffset;
  let sent = 0;
  let skipped = 0;

  const iter = session.client.iterDownload({
    file: msg.media!,
    offset: helpers.returnBigInt(alignedOffset),
    requestSize: 512 * 1024,
  });

  for await (const rawChunk of iter) {
    if (isAborted()) break;
    let chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    if (skipped < skipPrefix) {
      const toSkip = Math.min(chunk.length, skipPrefix - skipped);
      chunk = chunk.subarray(toSkip);
      skipped += toSkip;
    }
    if (chunk.length === 0) continue;

    const remaining = neededBytes - sent;
    if (chunk.length > remaining) {
      chunk = chunk.subarray(0, remaining);
    }

    await onChunk(chunk);
    sent += chunk.length;
    if (sent >= neededBytes || isAborted()) break;
  }

  return sent;
}

/**
 * Streams file bytes directly from Telegram MTProto to an HTTP response without buffering
 * the entire file in RAM. Supports RFC 7233 partial ranges (including suffix ranges for MP4
 * seeking), HEAD metadata requests, multi-part (>1.9 GiB) files, and immediate abort on seek/close.
 */
export async function streamFileFromDrive(
  session: ActiveSession,
  itemId: string,
  options: {
    rangeHeader?: string;
    headOnly?: boolean;
    isAborted: () => boolean;
    onHeaders: (info: StreamRangeHeadersInfo) => void;
    onChunk: (chunk: Buffer) => Promise<void>;
  }
): Promise<void> {
  const item = session.index.items.find((entry) => entry.id === itemId && entry.type === 'file');
  if (!item) {
    throw new Error('File not found in Telegram Drive.');
  }

  // Case 1: Multi-part (>1.9 GiB) chunked Telegram files
  if (item.parts && item.parts.length > 1) {
    const totalSize = item.size > 0 ? item.size : item.parts.reduce((acc, p) => acc + p.size, 0);
    if (totalSize === 0) {
      options.onHeaders({ item, status: 200, start: 0, end: 0, totalSize: 0, contentLength: 0 });
      return;
    }

    const parsed = parseHttpByteRange(options.rangeHeader, totalSize);
    if (parsed.hasRange && !parsed.satisfiable) {
      options.onHeaders({ item, status: 416, start: 0, end: 0, totalSize, contentLength: 0 });
      return;
    }

    const start = parsed.hasRange ? parsed.start : 0;
    const end = parsed.hasRange ? parsed.end : totalSize - 1;
    const contentLength = end - start + 1;
    options.onHeaders({
      item,
      status: parsed.hasRange ? 206 : 200,
      start,
      end,
      totalSize,
      contentLength,
    });

    if (options.headOnly || options.isAborted()) return;

    const entity = resolveChatEntity(session, item.telegramChatId);
    let cursor = start;
    while (cursor <= end && !options.isAborted()) {
      const part = item.parts.find((p) => cursor >= p.offset && cursor < p.offset + p.size);
      if (!part) break;
      const localStart = cursor - part.offset;
      const localEnd = Math.min(part.size - 1, end - part.offset);
      const localNeed = localEnd - localStart + 1;

      const msgs = await session.client.getMessages(entity, { ids: [part.messageId] });
      const partMsg = msgs[0];
      if (!partMsg || !partMsg.media) {
        throw new Error('Underlying Telegram file part is no longer available.');
      }
      const streamed = await streamTelegramMessageSlice(
        session,
        partMsg,
        localStart,
        localNeed,
        options.onChunk,
        options.isAborted
      );
      if (streamed === 0) break;
      cursor += streamed;
    }
    return;
  }

  // Case 2: Single Telegram message (Document or compressed Photo)
  const { msg } = await fetchTelegramFileMessage(session, itemId);

  if (msg.media instanceof Api.MessageMediaPhoto) {
    const data = await session.client.downloadMedia(msg, {});
    const full = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
    const totalSize = full.length;
    if (totalSize === 0) {
      options.onHeaders({ item, status: 200, start: 0, end: 0, totalSize: 0, contentLength: 0 });
      return;
    }
    const parsed = parseHttpByteRange(options.rangeHeader, totalSize);
    if (parsed.hasRange && !parsed.satisfiable) {
      options.onHeaders({ item, status: 416, start: 0, end: 0, totalSize, contentLength: 0 });
      return;
    }
    const start = parsed.hasRange ? parsed.start : 0;
    const end = parsed.hasRange ? parsed.end : totalSize - 1;
    const slice = full.subarray(start, end + 1);
    options.onHeaders({
      item,
      status: parsed.hasRange ? 206 : 200,
      start,
      end,
      totalSize,
      contentLength: slice.length,
    });
    if (!options.headOnly && !options.isAborted() && slice.length > 0) {
      await options.onChunk(slice);
    }
    return;
  }

  let totalSize = item.size;
  if (msg.media instanceof Api.MessageMediaDocument && msg.media.document instanceof Api.Document) {
    const docSize = Number(msg.media.document.size ?? 0);
    if (docSize > 0 && item.size > 0) {
      totalSize = docSize;
    }
  }

  if (totalSize === 0) {
    options.onHeaders({ item, status: 200, start: 0, end: 0, totalSize: 0, contentLength: 0 });
    return;
  }

  const parsed = parseHttpByteRange(options.rangeHeader, totalSize);
  if (parsed.hasRange && !parsed.satisfiable) {
    options.onHeaders({ item, status: 416, start: 0, end: 0, totalSize, contentLength: 0 });
    return;
  }

  const start = parsed.hasRange ? parsed.start : 0;
  const end = parsed.hasRange ? parsed.end : totalSize - 1;
  const contentLength = end - start + 1;
  options.onHeaders({
    item,
    status: parsed.hasRange ? 206 : 200,
    start,
    end,
    totalSize,
    contentLength,
  });

  if (options.headOnly || options.isAborted()) return;

  await streamTelegramMessageSlice(session, msg, start, contentLength, options.onChunk, options.isAborted);
}

function isDescendant(items: DriveItem[], ancestorId: string, candidateId: string | null): boolean {
  let current = candidateId;
  const visited = new Set<string>();
  while (current) {
    if (current === ancestorId) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    const node = items.find((i) => i.id === current);
    current = node ? node.parentId : null;
  }
  return false;
}

export async function updateItemMetadata(
  session: ActiveSession,
  itemId: string,
  updates: {
    name?: string;
    parentId?: string | null;
    starred?: boolean;
    trashed?: boolean;
  }
): Promise<DriveItem> {
  const item = session.index.items.find((entry) => entry.id === itemId);
  if (!item) {
    throw new Error('Item not found.');
  }

  if (typeof updates.name === 'string') {
    item.name = sanitizeItemName(updates.name);
    if (item.type === 'file') {
      item.mimeType = guessMimeType(item.name, item.mimeType);
    }
  }

  if (updates.parentId !== undefined) {
    if (updates.parentId !== null) {
      const target = session.index.items.find(
        (entry) => entry.id === updates.parentId && entry.type === 'folder' && !entry.trashed
      );
      if (!target) {
        throw new Error('Target folder does not exist.');
      }
      if (item.type === 'folder' && isDescendant(session.index.items, item.id, updates.parentId)) {
        throw new Error('Cannot move a folder into itself or one of its subfolders.');
      }
    }
    item.parentId = updates.parentId;
  }

  if (typeof updates.starred === 'boolean') {
    item.starred = updates.starred;
  }

  const nowIso = new Date().toISOString();

  if (typeof updates.trashed === 'boolean') {
    if (updates.trashed && isProtectedSourceFolderId(item.id)) {
      throw new Error('Synced Telegram source folders (Saved Messages and Private Channels) cannot be moved to Trash.');
    }

    item.trashed = updates.trashed;

    if (item.type === 'folder') {
      // Cascade trash / restore across all non-protected descendant folders and files
      const affectedIds = new Set<string>([item.id]);
      let added = true;
      while (added) {
        added = false;
        for (const candidate of session.index.items) {
          if (candidate.parentId && affectedIds.has(candidate.parentId) && !affectedIds.has(candidate.id)) {
            if (!isProtectedSourceFolderId(candidate.id)) {
              affectedIds.add(candidate.id);
              added = true;
            }
          }
        }
      }
      for (const candidate of session.index.items) {
        if (candidate.id !== item.id && affectedIds.has(candidate.id)) {
          candidate.trashed = updates.trashed;
          candidate.updatedAt = nowIso;
        }
      }
    }

    // When restoring an item whose parent folder is still trashed or missing, bring it back to root Drive so it is immediately visible
    if (!updates.trashed && item.parentId) {
      const parent = session.index.items.find((entry) => entry.id === item.parentId && entry.type === 'folder');
      if (!parent || parent.trashed) {
        item.parentId = null;
      }
    }
  }

  item.updatedAt = nowIso;
  await persistIndexToTelegram(session);
  return item;
}

export async function permanentlyDeleteItem(session: ActiveSession, itemId: string): Promise<string[]> {
  const target = session.index.items.find((entry) => entry.id === itemId);
  if (!target) {
    throw new Error('Item not found.');
  }
  if (isProtectedSourceFolderId(target.id)) {
    throw new Error('Synced Telegram source folders cannot be permanently deleted.');
  }

  const toDelete = new Set<string>([itemId]);
  if (target.type === 'folder') {
    let added = true;
    while (added) {
      added = false;
      for (const item of session.index.items) {
        if (item.parentId && toDelete.has(item.parentId) && !toDelete.has(item.id)) {
          toDelete.add(item.id);
          added = true;
        }
      }
    }
  }

  const msgIdsByChat = new Map<string, number[]>();
  for (const item of session.index.items) {
    if (!toDelete.has(item.id)) continue;
    const key = item.telegramChatId || '__storage__';
    const list = msgIdsByChat.get(key) ?? [];
    if (typeof item.telegramMessageId === 'number') {
      list.push(item.telegramMessageId);
    }
    for (const part of item.parts ?? []) {
      if (!list.includes(part.messageId)) {
        list.push(part.messageId);
      }
    }
    if (list.length > 0) {
      msgIdsByChat.set(key, list);
    }
  }

  for (const [chatKey, ids] of msgIdsByChat.entries()) {
    const entity = chatKey === '__storage__' ? session.storageEntity : resolveChatEntity(session, chatKey);
    await session.client.deleteMessages(entity, ids, { revoke: true }).catch(() => undefined);
  }

  session.index.items = session.index.items.filter((item) => !toDelete.has(item.id));
  await persistIndexToTelegram(session);
  return Array.from(toDelete);
}

export async function emptyTrash(session: ActiveSession): Promise<string[]> {
  const trashedItems = session.index.items.filter((item) => item.trashed && !isProtectedSourceFolderId(item.id));
  if (trashedItems.length === 0) {
    return [];
  }

  const toDelete = new Set<string>(trashedItems.map((i) => i.id));
  const msgIdsByChat = new Map<string, number[]>();
  for (const item of trashedItems) {
    const key = item.telegramChatId || '__storage__';
    const list = msgIdsByChat.get(key) ?? [];
    if (typeof item.telegramMessageId === 'number') {
      list.push(item.telegramMessageId);
    }
    for (const part of item.parts ?? []) {
      if (!list.includes(part.messageId)) {
        list.push(part.messageId);
      }
    }
    if (list.length > 0) {
      msgIdsByChat.set(key, list);
    }
  }

  for (const [chatKey, ids] of msgIdsByChat.entries()) {
    const entity = chatKey === '__storage__' ? session.storageEntity : resolveChatEntity(session, chatKey);
    await session.client.deleteMessages(entity, ids, { revoke: true }).catch(() => undefined);
  }

  session.index.items = session.index.items.filter((item) => !toDelete.has(item.id));
  await persistIndexToTelegram(session);
  return Array.from(toDelete);
}

export async function copyItemInDrive(
  session: ActiveSession,
  sourceItemId: string,
  targetParentId: string | null,
  rawNewName: string
): Promise<DriveItem> {
  const source = session.index.items.find((entry) => entry.id === sourceItemId && !entry.trashed);
  if (!source) {
    throw new Error('Source item not found.');
  }
  const newName = sanitizeItemName(rawNewName);
  if (source.type === 'folder') {
    return createFolder(session, newName, targetParentId);
  }
  const { buffer } = await downloadFileFromDrive(session, source.id);
  return uploadFileToDrive(session, newName, buffer, source.mimeType, targetParentId);
}
