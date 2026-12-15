import 'dotenv/config';
import { execFile } from 'child_process';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import multer from 'multer';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// Prevent transient GramJS WebSocket / MTProto background rejections from crashing the server
process.on('unhandledRejection', (reason) => {
  console.warn('[TeleMount] Unhandled promise rejection:', reason instanceof Error ? reason.message : reason);
});
process.on('uncaughtException', (err) => {
  console.error('[TeleMount] Uncaught exception:', err instanceof Error ? err.message : err);
});
import {
  type ActiveSession,
  TelegramAuthError,
  cancelQrLogin,
  cancelResumableUpload,
  createFolder,
  emptyTrash,
  getResumableUploadStatus,
  getSessionByToken,
  getWebDavMountInfo,
  guessMimeType,
  initResumableUpload,
  isTelegramConfigured,
  loadAndReconcileIndex,
  logoutSession,
  permanentlyDeleteItem,
  pollQrLogin,
  resolvePlaybackMimeType,
  restoreSessionByToken,
  sanitizeItemName,
  startPhoneLogin,
  startQrLogin,
  startResumableUploadFinalize,
  streamFileFromDrive,
  updateItemMetadata,
  uploadFilePathToDrive,
  uploadFileToDrive,
  verifyPhoneLogin,
  verifyQrPassword,
  writeResumableUploadChunk,
} from './server/telegramDrive.ts';
import { createWebDavRouter } from './server/webdav.ts';
import {
  buildMacAppZipBuffer,
  buildMacDmgGeneratorCommand,
  buildMacUpdateBundleZipBuffer,
  computeBuildInfo,
  readInstalledBuildMeta,
} from './server/macPackager.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SESSION_COOKIE_NAME = 'telemount_sid';
const IS_MAC_DESKTOP_MODE = process.env.TELEMOUNT_DESKTOP_MODE === '1' && process.platform === 'darwin';
const DESKTOP_MOUNT_POINT = process.env.MOUNT_POINT?.trim() || path.join(os.homedir(), 'TeleMount');
const PORT = Number.parseInt(process.env.PORT || '3000', 10);

const MULTER_TMP_DIR = path.resolve(os.tmpdir(), 'telemount-multipart');
if (!fs.existsSync(MULTER_TMP_DIR)) {
  fs.mkdirSync(MULTER_TMP_DIR, { recursive: true });
}

const MAC_BIN = {
  mount: fs.existsSync('/sbin/mount') ? '/sbin/mount' : 'mount',
  umount: fs.existsSync('/sbin/umount') ? '/sbin/umount' : 'umount',
  mountWebdav: fs.existsSync('/sbin/mount_webdav') ? '/sbin/mount_webdav' : 'mount_webdav',
  diskutil: fs.existsSync('/usr/sbin/diskutil') ? '/usr/sbin/diskutil' : 'diskutil',
  open: fs.existsSync('/usr/bin/open') ? '/usr/bin/open' : 'open',
  osascript: fs.existsSync('/usr/bin/osascript') ? '/usr/bin/osascript' : 'osascript',
  unzip: fs.existsSync('/usr/bin/unzip') ? '/usr/bin/unzip' : 'unzip',
  npm: fs.existsSync('/opt/homebrew/bin/npm')
    ? '/opt/homebrew/bin/npm'
    : fs.existsSync('/usr/local/bin/npm')
      ? '/usr/local/bin/npm'
      : 'npm',
};

const DESKTOP_DATA_DIR = process.env.TELEMOUNT_DATA_DIR?.trim() || path.join(os.homedir(), '.telemount-mac');
const UPDATE_SOURCE_FILE = path.resolve(DESKTOP_DATA_DIR, 'update-source.json');

function execFileAsync(
  file: string,
  args: string[],
  timeout = 12000
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function normalizeUpdateServerUrl(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
    if (parsed.protocol !== 'https:' && !isLocalHttp) {
      return null;
    }
    return `${parsed.protocol}//${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function getConfiguredUpdateServerUrl(): string | null {
  if (IS_MAC_DESKTOP_MODE) {
    try {
      if (fs.existsSync(UPDATE_SOURCE_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(UPDATE_SOURCE_FILE, 'utf8')) as { serverUrl?: string };
        const saved = normalizeUpdateServerUrl(parsed.serverUrl);
        if (saved) return saved;
      }
    } catch {
      // Fall back to build-meta.json
    }
  }
  const envUrl = normalizeUpdateServerUrl(process.env.TELEMOUNT_UPDATE_URL);
  if (envUrl) return envUrl;
  const meta = readInstalledBuildMeta(__dirname);
  const fromMeta = normalizeUpdateServerUrl(meta.updateServerUrl);
  if (fromMeta) return fromMeta;
  return null;
}

let cachedServerBuildMeta: { key: string; expiresAt: number; meta: ReturnType<typeof computeBuildInfo> } | null = null;

function getCurrentServerBuildMeta(req?: Request) {
  if (IS_MAC_DESKTOP_MODE) {
    const installed = readInstalledBuildMeta(__dirname);
    return {
      ...installed,
      updateServerUrl: getConfiguredUpdateServerUrl() || installed.updateServerUrl,
    };
  }
  const baseUrl = req ? getBaseUrl(req) : '';
  const now = Date.now();
  if (cachedServerBuildMeta && cachedServerBuildMeta.key === baseUrl && cachedServerBuildMeta.expiresAt > now) {
    return cachedServerBuildMeta.meta;
  }
  const meta = computeBuildInfo(__dirname, baseUrl || undefined);
  cachedServerBuildMeta = { key: baseUrl, expiresAt: now + 5000, meta };
  return meta;
}

// IMPORTANT: All macOS mount/unmount helpers MUST be 100% asynchronous and NEVER call
// fs.readdirSync() on the mounted WebDAV directory from inside this Node.js process,
// because a synchronous VFS call back into http://127.0.0.1:PORT/webdav/ deadlocks the
// single-threaded Node event loop and freezes macOS Finder!
async function getActiveDesktopMountPointAsync(): Promise<string | null> {
  if (!IS_MAC_DESKTOP_MODE) return null;
  try {
    const { stdout } = await execFileAsync(MAC_BIN.mount, [], 4000);
    const lines = stdout.split(/\r?\n/);
    for (const line of lines) {
      if (line.includes(` on ${DESKTOP_MOUNT_POINT} `)) {
        return DESKTOP_MOUNT_POINT;
      }
    }
    const localNeedle = `127.0.0.1:${PORT}/webdav`;
    const localhostNeedle = `localhost:${PORT}/webdav`;
    for (const line of lines) {
      if (line.includes(localNeedle) || line.includes(localhostNeedle)) {
        const m = /\son\s+(.+?)\s+\(/.exec(line);
        if (m && m[1]) {
          return m[1].trim();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function openMountInFinder(mountPoint: string): void {
  if (!IS_MAC_DESKTOP_MODE) return;
  const safePath = mountPoint.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  execFile(
    MAC_BIN.osascript,
    ['-e', 'tell application "Finder"', '-e', `open POSIX file "${safePath}"`, '-e', 'activate', '-e', 'end tell'],
    { timeout: 6000 },
    (err) => {
      if (err) {
        execFile(MAC_BIN.open, [mountPoint], { timeout: 6000 }, () => undefined);
      }
    }
  );
}

async function unmountDesktopFinderDriveAsync(): Promise<void> {
  if (!IS_MAC_DESKTOP_MODE) return;
  const activePoint = await getActiveDesktopMountPointAsync();
  if (!activePoint) return;
  try {
    await execFileAsync(MAC_BIN.umount, [activePoint], 6000);
  } catch {
    try {
      await execFileAsync(MAC_BIN.diskutil, ['unmount', 'force', activePoint], 6000);
    } catch {
      // Ignore if already unmounted
    }
  }
}

let desktopMountInFlight: Promise<{ mounted: boolean; mountPoint: string; error?: string }> | null = null;

async function ensureDesktopFinderMounted(
  session: ActiveSession,
  openInFinder = false
): Promise<{ mounted: boolean; mountPoint: string; error?: string }> {
  if (!IS_MAC_DESKTOP_MODE) {
    return { mounted: false, mountPoint: DESKTOP_MOUNT_POINT, error: 'Not running in macOS desktop mode.' };
  }

  if (desktopMountInFlight) {
    const existing = await desktopMountInFlight;
    if (existing.mounted && openInFinder) {
      openMountInFinder(existing.mountPoint);
    }
    return existing;
  }

  desktopMountInFlight = (async () => {
    try {
      const existingMount = await getActiveDesktopMountPointAsync();
      if (existingMount) {
        if (openInFinder) openMountInFinder(existingMount);
        return { mounted: true, mountPoint: existingMount };
      }

      await fs.promises.mkdir(DESKTOP_MOUNT_POINT, { recursive: true });
      const authUrl = `http://${encodeURIComponent(session.webdavUser)}:${encodeURIComponent(session.webdavPass)}@127.0.0.1:${PORT}/webdav/`;
      let mountWebdavErr = '';

      // Primary: mount directly at ~/TeleMount using macOS mount_webdav (non-blocking)
      try {
        await execFileAsync(MAC_BIN.mountWebdav, ['-S', '-v', 'TeleMount', authUrl, DESKTOP_MOUNT_POINT], 12000);
      } catch (firstErr: unknown) {
        mountWebdavErr = firstErr instanceof Error ? firstErr.message : String(firstErr);
        console.warn('[TeleMount] mount_webdav primary attempt failed, trying Finder mount volume:', mountWebdavErr);

        // Fallback: native macOS Finder NetAuthAgent mount volume
        const safeUrl = authUrl.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        try {
          await execFileAsync(MAC_BIN.osascript, ['-e', `mount volume "${safeUrl}"`], 12000);
        } catch (secondErr: unknown) {
          const secondMsg = secondErr instanceof Error ? secondErr.message : String(secondErr);
          throw new Error(secondMsg || mountWebdavErr);
        }
      }

      const finalMountPoint = (await getActiveDesktopMountPointAsync()) || DESKTOP_MOUNT_POINT;
      if (openInFinder) {
        openMountInFinder(finalMountPoint);
      }
      return { mounted: true, mountPoint: finalMountPoint };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to mount ~/TeleMount in Finder.';
      console.warn('[TeleMount] Finder mount error:', msg);
      return { mounted: false, mountPoint: DESKTOP_MOUNT_POINT, error: msg };
    } finally {
      desktopMountInFlight = null;
    }
  })();

  return desktopMountInFlight;
}

// Disk-backed multer without artificial 50 MB cap for direct multipart uploads
const upload = multer({
  dest: MULTER_TMP_DIR,
});

function getBaseUrl(req: Request): string {
  const configured = process.env.APP_URL?.trim();
  if (configured && /^https?:\/\//i.test(configured)) {
    return configured.replace(/\/+$/, '');
  }
  const proto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim() || req.protocol;
  const host = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.headers.host || 'localhost:3000';
  return `${proto}://${host}`;
}

function isHttpsRequest(req: Request): boolean {
  const forwardedProto = (req.headers['x-forwarded-proto'] as string)?.split(',')[0]?.trim();
  return req.secure || forwardedProto === 'https';
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie;
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    result[key] = decodeURIComponent(val);
  }
  return result;
}

function setSessionCookie(req: Request, res: Response, token: string): void {
  const baseAttrs = `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=2592000`;
  const cookieHeader = isHttpsRequest(req)
    ? `${baseAttrs}; Secure; SameSite=None; Partitioned`
    : `${baseAttrs}; SameSite=Lax`;
  res.setHeader('Set-Cookie', cookieHeader);
}

function clearSessionCookie(req: Request, res: Response): void {
  const baseAttrs = `${SESSION_COOKIE_NAME}=; HttpOnly; Path=/; Max-Age=0`;
  const cookieHeader = isHttpsRequest(req)
    ? `${baseAttrs}; Secure; SameSite=None; Partitioned`
    : `${baseAttrs}; SameSite=Lax`;
  res.setHeader('Set-Cookie', cookieHeader);
}

async function extractSessionFromRequest(req: Request): Promise<{ session: ActiveSession | null; viaCookie: boolean }> {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    const bearerToken = auth.slice(7).trim();
    const session = getSessionByToken(bearerToken) ?? (await restoreSessionByToken(bearerToken));
    if (session) return { session, viaCookie: false };
  }
  const cookies = parseCookies(req);
  const cookieToken = cookies[SESSION_COOKIE_NAME];
  if (cookieToken) {
    const session = getSessionByToken(cookieToken) ?? (await restoreSessionByToken(cookieToken));
    if (session) return { session, viaCookie: true };
  }
  return { session: null, viaCookie: false };
}

function verifyCsrfForCookieMutation(req: Request): boolean {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase())) return true;
  if (req.headers['x-requested-with'] === 'XMLHttpRequest') return true;
  const origin = req.headers.origin;
  const expectedHost = (req.headers['x-forwarded-host'] as string)?.split(',')[0]?.trim() || req.headers.host;
  if (typeof origin === 'string' && expectedHost) {
    try {
      return new URL(origin).host === expectedHost;
    } catch {
      return false;
    }
  }
  return false;
}

async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const { session, viaCookie } = await extractSessionFromRequest(req);
  if (!session) {
    res.status(401).json({ error: 'Not authenticated. Please sign in with Telegram.' });
    return;
  }
  if (viaCookie && !verifyCsrfForCookieMutation(req)) {
    res.status(403).json({ error: 'Invalid request origin.' });
    return;
  }
  (req as Request & { driveSession: ActiveSession }).driveSession = session;
  next();
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);

  // WebDAV server for native macOS Finder mounting (/webdav)
  app.use('/webdav', createWebDavRouter());

  // Binary chunk endpoint for resumable uploads (must be registered before JSON parser)
  app.put(
    '/api/drive/uploads/:uploadId/chunk',
    requireAuth,
    express.raw({ type: 'application/octet-stream', limit: '8mb' }),
    async (req: Request, res: Response) => {
      try {
        const session = (req as Request & { driveSession: ActiveSession }).driveSession;
        const uploadId = String(req.params.uploadId);
        const offset = Number.parseInt(String(req.query.offset ?? '0'), 10);
        const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const result = await writeResumableUploadChunk(session, uploadId, offset, body);
        res.json(result);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Failed to write upload chunk.';
        res.status(400).json({ error: msg });
      }
    }
  );

  // JSON parsing for API routes
  app.use('/api', express.json({ limit: '25mb' }));

  // Fast liveness probe for macOS Desktop App launcher, in-place updater & container health checks
  app.get('/api/health', (req: Request, res: Response) => {
    const build = getCurrentServerBuildMeta(req);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      desktopMode: IS_MAC_DESKTOP_MODE,
      version: build.version,
      buildId: build.buildId,
    });
  });

  // Public version & deterministic build fingerprint endpoint (zero secrets)
  app.get('/api/app/version', (req: Request, res: Response) => {
    const build = getCurrentServerBuildMeta(req);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      version: build.version,
      buildId: build.buildId,
      builtAt: build.builtAt,
      desktopMode: IS_MAC_DESKTOP_MODE,
      updateServerUrl: build.updateServerUrl || null,
    });
  });

  // Auth configuration check (exposes no secrets)
  app.get('/api/auth/config', (req: Request, res: Response) => {
    res.json({
      telegramConfigured: isTelegramConfigured(),
      appUrl: getBaseUrl(req),
      desktopMode: IS_MAC_DESKTOP_MODE,
      desktopMountPoint: IS_MAC_DESKTOP_MODE ? DESKTOP_MOUNT_POINT : undefined,
    });
  });

  // Restore active session across browser page refreshes and server restarts via HttpOnly cookie
  app.get('/api/auth/session', async (req: Request, res: Response) => {
    const { session } = await extractSessionFromRequest(req);
    if (!session) {
      res.json({ authenticated: false });
      return;
    }
    if (IS_MAC_DESKTOP_MODE) {
      void ensureDesktopFinderMounted(session, false);
    }
    res.json({
      authenticated: true,
      account: session.account,
      items: session.index.items,
      lastSyncedAt: session.lastSyncedAt,
      mountInfo: getWebDavMountInfo(session, getBaseUrl(req)),
    });
  });

  // Step 1: Send Telegram login verification code to phone number
  app.post('/api/auth/send-code', async (req: Request, res: Response) => {
    try {
      const phone = typeof req.body?.phone === 'string' ? req.body.phone : '';
      const result = await startPhoneLogin(phone);
      res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to send Telegram verification code.';
      if (msg === 'TELEGRAM_NOT_CONFIGURED') {
        res.status(503).json({
          error:
            'Telegram API credentials are not configured on the server. Add TELEGRAM_API_ID and TELEGRAM_API_HASH in Settings → Secrets.',
        });
        return;
      }
      if (err instanceof TelegramAuthError) {
        res.status(err.code === 'FLOOD_WAIT' ? 429 : 400).json({
          error: err.message,
          code: err.code,
          floodSeconds: err.floodSeconds,
          suggestQr: Boolean(err.suggestQr),
        });
        return;
      }
      res.status(400).json({ error: msg });
    }
  });

  // Step 2: Verify Telegram login code (and optional 2FA password)
  app.post('/api/auth/verify-code', async (req: Request, res: Response) => {
    try {
      const authFlowId = typeof req.body?.authFlowId === 'string' ? req.body.authFlowId : '';
      const code = typeof req.body?.code === 'string' ? req.body.code : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : undefined;
      if (!authFlowId) {
        res.status(400).json({ error: 'Missing authentication session identifier.' });
        return;
      }

      const result = await verifyPhoneLogin(authFlowId, code, password);
      if (result.requiresPassword) {
        res.json({ requiresPassword: true });
        return;
      }

      const session = getSessionByToken(result.token);
      const mountInfo = session ? getWebDavMountInfo(session, getBaseUrl(req)) : null;

      // Persist session securely across page refreshes using an HttpOnly cookie
      setSessionCookie(req, res, result.token);
      if (IS_MAC_DESKTOP_MODE && session) {
        void ensureDesktopFinderMounted(session, true);
      }

      res.json({
        requiresPassword: false,
        account: result.account,
        items: result.items,
        lastSyncedAt: result.lastSyncedAt,
        mountInfo,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Verification failed.';
      res.status(400).json({ error: msg });
    }
  });

  // Alternative sign-in: Telegram QR Code (immune to cloud IP SMS/phone-code FLOOD_WAIT limits)
  app.post('/api/auth/qr/start', async (_req: Request, res: Response) => {
    try {
      const result = await startQrLogin();
      res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to start Telegram QR login.';
      if (msg === 'TELEGRAM_NOT_CONFIGURED') {
        res.status(503).json({
          error:
            'Telegram API credentials are not configured on the server. Add TELEGRAM_API_ID and TELEGRAM_API_HASH in Settings → Secrets.',
        });
        return;
      }
      res.status(400).json({ error: msg });
    }
  });

  app.get('/api/auth/qr/status/:qrFlowId', async (req: Request, res: Response) => {
    try {
      const qrFlowId = String(req.params.qrFlowId || '');
      const result = await pollQrLogin(qrFlowId);
      if (result.status === 'authorized') {
        const session = getSessionByToken(result.token);
        const mountInfo = session ? getWebDavMountInfo(session, getBaseUrl(req)) : null;
        setSessionCookie(req, res, result.token);
        if (IS_MAC_DESKTOP_MODE && session) {
          void ensureDesktopFinderMounted(session, true);
        }
        res.json({
          status: 'authorized',
          account: result.account,
          items: result.items,
          lastSyncedAt: result.lastSyncedAt,
          mountInfo,
        });
        return;
      }
      res.json(result);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to check QR login status.';
      res.status(400).json({ status: 'expired', error: msg });
    }
  });

  app.post('/api/auth/qr/password', async (req: Request, res: Response) => {
    try {
      const qrFlowId = typeof req.body?.qrFlowId === 'string' ? req.body.qrFlowId : '';
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!qrFlowId) {
        res.status(400).json({ error: 'Missing QR login session identifier.' });
        return;
      }
      const result = await verifyQrPassword(qrFlowId, password);
      const session = getSessionByToken(result.token);
      const mountInfo = session ? getWebDavMountInfo(session, getBaseUrl(req)) : null;
      setSessionCookie(req, res, result.token);
      if (IS_MAC_DESKTOP_MODE && session) {
        void ensureDesktopFinderMounted(session, true);
      }
      res.json({
        account: result.account,
        items: result.items,
        lastSyncedAt: result.lastSyncedAt,
        mountInfo,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Two-step verification failed.';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/auth/qr/cancel', async (req: Request, res: Response) => {
    const qrFlowId = typeof req.body?.qrFlowId === 'string' ? req.body.qrFlowId : '';
    if (qrFlowId) {
      await cancelQrLogin(qrFlowId).catch(() => undefined);
    }
    res.json({ ok: true });
  });

  app.post('/api/auth/logout', requireAuth, async (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    if (IS_MAC_DESKTOP_MODE) {
      await unmountDesktopFinderDriveAsync();
    }
    await logoutSession(session.token);
    clearSessionCookie(req, res);
    res.json({ ok: true });
  });

  // Drive tree & sync
  app.get('/api/drive/tree', requireAuth, (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    res.json({
      account: session.account,
      items: session.index.items,
      lastSyncedAt: session.lastSyncedAt,
      mountInfo: getWebDavMountInfo(session, getBaseUrl(req)),
    });
  });

  app.post('/api/drive/sync', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const items = await loadAndReconcileIndex(session);
      res.json({ items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to sync with Telegram Drive.';
      res.status(500).json({ error: msg });
    }
  });

  // Create folder
  app.post('/api/drive/folder', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const parentId = typeof req.body?.parentId === 'string' && req.body.parentId.length > 0 ? req.body.parentId : null;
      if (!name.trim()) {
        res.status(400).json({ error: 'Folder name is required.' });
        return;
      }
      const folder = await createFolder(session, name, parentId);
      res.status(201).json({ item: folder, items: session.index.items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to create folder.';
      res.status(400).json({ error: msg });
    }
  });

  // Create text/code file directly
  app.post('/api/drive/file/create', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const parentId = typeof req.body?.parentId === 'string' && req.body.parentId.length > 0 ? req.body.parentId : null;
      if (!name.trim()) {
        res.status(400).json({ error: 'File name is required.' });
        return;
      }
      const buffer = Buffer.from(content, 'utf8');
      const mimeType = guessMimeType(name, 'text/plain');
      const item = await uploadFileToDrive(session, name, buffer, mimeType, parentId);
      res.status(201).json({ item, items: session.index.items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to create file.';
      res.status(400).json({ error: msg });
    }
  });

  // Resumable chunked upload endpoints (no file size limit)
  app.post('/api/drive/uploads/init', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName : '';
      const fileSize = typeof req.body?.fileSize === 'number' ? req.body.fileSize : -1;
      const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType : undefined;
      const parentId = typeof req.body?.parentId === 'string' && req.body.parentId.length > 0 ? req.body.parentId : null;
      const lastModified = typeof req.body?.lastModified === 'number' ? req.body.lastModified : undefined;

      if (!fileName.trim() || fileSize < 0) {
        res.status(400).json({ error: 'Valid fileName and fileSize are required.' });
        return;
      }

      const init = await initResumableUpload(session, { fileName, fileSize, mimeType, parentId, lastModified });
      res.status(201).json(init);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to initialize upload.';
      res.status(400).json({ error: msg });
    }
  });

  app.get('/api/drive/uploads/:uploadId/status', requireAuth, (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const status = getResumableUploadStatus(session, String(req.params.uploadId));
      res.json(status);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Upload not found.';
      res.status(404).json({ error: msg });
    }
  });

  app.post('/api/drive/uploads/:uploadId/complete', requireAuth, (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const status = startResumableUploadFinalize(session, String(req.params.uploadId));
      res.status(202).json(status);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to finalize upload.';
      res.status(400).json({ error: msg });
    }
  });

  app.delete('/api/drive/uploads/:uploadId', requireAuth, async (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    await cancelResumableUpload(session, String(req.params.uploadId));
    res.json({ ok: true });
  });

  // Direct multipart upload (disk-backed, no 50 MB restriction)
  app.post('/api/drive/upload', requireAuth, upload.single('file'), async (req: Request, res: Response) => {
    const uploadedFile = req.file;
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      if (!uploadedFile) {
        res.status(400).json({ error: 'No file provided.' });
        return;
      }
      const parentId =
        typeof req.body?.parentId === 'string' && req.body.parentId.length > 0 ? req.body.parentId : null;
      const item = await uploadFilePathToDrive(
        session,
        uploadedFile.originalname,
        uploadedFile.path,
        uploadedFile.size,
        uploadedFile.mimetype || guessMimeType(uploadedFile.originalname),
        parentId
      );
      res.status(201).json({ item, items: session.index.items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'File upload failed.';
      res.status(400).json({ error: msg });
    } finally {
      if (uploadedFile?.path) {
        await fs.promises.unlink(uploadedFile.path).catch(() => undefined);
      }
    }
  });

  // Update file content and/or metadata
  app.put('/api/drive/item/:id', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const itemId = String(req.params.id);
      const existing = session.index.items.find((entry) => entry.id === itemId);
      if (!existing) {
        res.status(404).json({ error: 'Item not found.' });
        return;
      }

      if (typeof req.body?.content === 'string' && existing.type === 'file') {
        const nextName = typeof req.body?.name === 'string' ? req.body.name : existing.name;
        const buffer = Buffer.from(req.body.content, 'utf8');
        const mimeType = guessMimeType(nextName, existing.mimeType);
        const updated = await uploadFileToDrive(session, nextName, buffer, mimeType, existing.parentId, existing.id);
        res.json({ item: updated, items: session.index.items, lastSyncedAt: session.lastSyncedAt });
        return;
      }

      const updated = await updateItemMetadata(session, itemId, {
        name: typeof req.body?.name === 'string' ? req.body.name : undefined,
        parentId:
          req.body?.parentId === null || typeof req.body?.parentId === 'string' ? req.body.parentId : undefined,
        starred: typeof req.body?.starred === 'boolean' ? req.body.starred : undefined,
        trashed: typeof req.body?.trashed === 'boolean' ? req.body.trashed : undefined,
      });

      res.json({ item: updated, items: session.index.items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to update item.';
      res.status(400).json({ error: msg });
    }
  });

  // Trash or permanently delete item
  app.delete('/api/drive/item/:id', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const itemId = String(req.params.id);
      const permanent = req.query.permanent === 'true';

      if (permanent) {
        await permanentlyDeleteItem(session, itemId);
      } else {
        await updateItemMetadata(session, itemId, { trashed: true });
      }

      res.json({ items: session.index.items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to delete item.';
      res.status(400).json({ error: msg });
    }
  });

  // Permanently empty all items in Trash
  app.delete('/api/drive/trash', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      await emptyTrash(session);
      res.json({ items: session.index.items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to empty Trash.';
      res.status(400).json({ error: msg });
    }
  });

  // Direct byte-stream endpoint for in-app media playback (images, music, videos, PDFs) & resumable downloads
  const handleStreamFileContent = async (req: Request, res: Response) => {
    let aborted = false;
    const markAborted = () => {
      aborted = true;
    };
    req.on('aborted', markAborted);
    res.on('close', markAborted);

    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const itemId = String(req.params.id);
      const isDownload = req.query.download === '1';
      const headOnly = req.method === 'HEAD';
      const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;

      await streamFileFromDrive(session, itemId, {
        rangeHeader,
        headOnly,
        isAborted: () => aborted || res.destroyed || res.writableEnded,
        onHeaders: (info) => {
          const safeFilename = sanitizeItemName(info.item.name).replace(/"/g, '');
          const resolvedMime = isDownload ? 'application/octet-stream' : resolvePlaybackMimeType(info.item);
          const isSafeInlineMedia =
            !isDownload &&
            ((resolvedMime.startsWith('image/') && !resolvedMime.includes('svg')) ||
              resolvedMime.startsWith('video/') ||
              resolvedMime.startsWith('audio/') ||
              resolvedMime === 'application/pdf');

          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader(
            'Content-Security-Policy',
            isSafeInlineMedia
              ? "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'"
              : "default-src 'none'; sandbox"
          );
          res.setHeader('Content-Type', resolvedMime);
          res.setHeader(
            'Content-Disposition',
            `${isDownload ? 'attachment' : 'inline'}; filename="${safeFilename}"`
          );
          if (!isDownload) {
            res.setHeader('Cache-Control', 'private, max-age=3600');
          }

          if (info.status === 416) {
            res.setHeader('Content-Range', `bytes */${info.totalSize}`);
            res.status(416);
            return;
          }

          if (info.status === 206) {
            res.setHeader('Content-Range', `bytes ${info.start}-${info.end}/${info.totalSize}`);
            res.setHeader('Content-Length', String(info.contentLength));
            res.status(206);
          } else {
            res.setHeader('Content-Length', String(info.contentLength));
            res.status(200);
          }

          if (headOnly || info.contentLength === 0) {
            res.end();
          }
        },
        onChunk: async (chunk) => {
          if (aborted || res.destroyed || res.writableEnded) return;
          const ok = res.write(chunk);
          if (!ok) {
            await new Promise<void>((resolve) => {
              const done = () => {
                res.off('drain', done);
                res.off('close', done);
                res.off('error', done);
                resolve();
              };
              res.once('drain', done);
              res.once('close', done);
              res.once('error', done);
            });
          }
        },
      });

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (err: unknown) {
      if (aborted || res.destroyed) return;
      const msg = err instanceof Error ? err.message : 'Unable to stream file.';
      if (!res.headersSent) {
        res.status(404).json({ error: msg });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      req.off('aborted', markAborted);
      res.off('close', markAborted);
    }
  };

  app.head('/api/drive/file/:id/content', requireAuth, handleStreamFileContent);
  app.get('/api/drive/file/:id/content', requireAuth, handleStreamFileContent);

  // Downloadable macOS Finder .command mount script with stale-mount cleanup & connectivity diagnostics
  app.get('/api/mac/mount-script', requireAuth, (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    const mountInfo = getWebDavMountInfo(session, getBaseUrl(req));
    const parsed = new URL(mountInfo.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      res.status(400).json({ error: 'Invalid server URL protocol.' });
      return;
    }
    const safeHost = parsed.host.replace(/[^a-zA-Z0-9.\-:]/g, '');
    const baseWebDavUrl = `${parsed.protocol}//${safeHost}/webdav`;
    const authUrl = `${parsed.protocol}//${encodeURIComponent(mountInfo.username)}:${encodeURIComponent(mountInfo.password)}@${safeHost}/webdav`;

    const script = `#!/bin/bash
set -u
MOUNT_POINT="$HOME/TeleMount"
WEBDAV_URL='${baseWebDavUrl}'
AUTH_URL='${authUrl}'

echo "Checking TeleMount WebDAV endpoint..."
HTTP_CODE=$(curl -sS -o /dev/null -w "%{http_code}" -X OPTIONS "$WEBDAV_URL" || echo "000")

if [ "$HTTP_CODE" = "302" ] || [ "$HTTP_CODE" = "403" ]; then
  echo ""
  echo "ERROR: Server returned HTTP $HTTP_CODE (private preview proxy)."
  echo "macOS Finder WebDAV cannot pass through private ais-dev preview URLs."
  echo "Use the Native Mac Drive (.command) option in TeleMount -> Mount in Finder:"
  echo "  It runs directly on your Mac (like Tele2Drive) and mounts ~/TeleMount with zero errors."
  exit 1
fi

if mount | grep -q " on $MOUNT_POINT "; then
  if ls "$MOUNT_POINT" >/dev/null 2>&1; then
    echo "TeleMount is already mounted at $MOUNT_POINT"
    open "$MOUNT_POINT"
    exit 0
  else
    echo "Cleaning up stale mount at $MOUNT_POINT..."
    umount "$MOUNT_POINT" 2>/dev/null || diskutil unmount force "$MOUNT_POINT" 2>/dev/null || true
  fi
fi

mkdir -p "$MOUNT_POINT"

echo "Mounting TeleMount Telegram Drive at $MOUNT_POINT..."
if mount_webdav -v "TeleMount" "$AUTH_URL" "$MOUNT_POINT"; then
  echo "Mounted successfully at $MOUNT_POINT"
  open "$MOUNT_POINT"
else
  echo "mount_webdav returned an error. Trying macOS Finder mount volume..."
  osascript -e "mount volume \\"$AUTH_URL\\""
fi
`;

    res.setHeader('Content-Type', 'application/x-sh; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="Mount-TeleMount.command"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(script);
  });

  // Downloadable self-contained Native Mac Drive launcher (Tele2Drive architecture for macOS)
  // Runs directly on the user's Mac on 127.0.0.1 — zero cloud proxy issues, zero kexts, zero server secrets embedded.
  app.get('/api/mac/local-drive-script', (_req: Request, res: Response) => {
    try {
      const daemonPath = path.resolve(__dirname, 'scripts', 'mac-drive.mjs');
      const daemonSource = fs.readFileSync(daemonPath, 'utf8');
      const encodedDaemon = Buffer.from(daemonSource, 'utf8').toString('base64');

      const launcher = `#!/bin/bash
set -e
APP_DIR="$HOME/.telemount-mac"

echo "======================================================"
echo "  TeleMount — Native macOS Telegram Drive Setup"
echo "======================================================"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "ERROR: Node.js 18+ is required to run TeleMount locally on your Mac."
  echo "Install it via Homebrew:  brew install node"
  echo "Or download from:         https://nodejs.org"
  exit 1
fi

mkdir -p "$APP_DIR"
chmod 700 "$APP_DIR"

# Write the local TeleMount macOS drive engine
cat << 'EOF_TELEMOUNT_B64' | (base64 -D 2>/dev/null || base64 -d) > "$APP_DIR/mac-drive.mjs"
${encodedDaemon}
EOF_TELEMOUNT_B64

if [ ! -f "$APP_DIR/package.json" ]; then
  cat << 'EOF_PKG' > "$APP_DIR/package.json"
{
  "name": "telemount-mac-drive",
  "private": true,
  "type": "module"
}
EOF_PKG
fi

if [ ! -d "$APP_DIR/node_modules/telegram" ] || [ ! -d "$APP_DIR/node_modules/qrcode" ]; then
  echo "Installing Telegram MTProto client once in $APP_DIR..."
  npm --prefix "$APP_DIR" install --no-audit --no-fund telegram qrcode
fi

exec node "$APP_DIR/mac-drive.mjs"
`;

      res.setHeader('Content-Type', 'application/x-sh; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="TeleMount-Mac-Drive.command"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(launcher);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to generate Native Mac Drive launcher.';
      res.status(500).json({ error: msg });
    }
  });

  // Downloadable native macOS .dmg builder (.command) using Apple hdiutil to create ~/Desktop/TeleMount-macOS.dmg
  // and immediately mount ~/TeleMount in Finder (zero server secrets embedded; available before login).
  app.get('/api/mac/dmg-builder-script', (req: Request, res: Response) => {
    try {
      const script = buildMacDmgGeneratorCommand(__dirname, getBaseUrl(req));
      res.setHeader('Content-Type', 'application/x-sh; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="Build-TeleMount-DMG.command"');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(script);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to generate macOS DMG builder.';
      res.status(500).json({ error: msg });
    }
  });

  // Downloadable ready-to-run TeleMount.app bundle inside a UNIX-permission .zip for macOS Archive Utility (available before login)
  app.get('/api/mac/app-zip', (req: Request, res: Response) => {
    try {
      const zipBuffer = buildMacAppZipBuffer(__dirname, getBaseUrl(req));
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="TeleMount-macOS.zip"');
      res.setHeader('Content-Length', String(zipBuffer.length));
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(zipBuffer);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to package TeleMount.app.';
      res.status(500).json({ error: msg });
    }
  });

  // In-place update payload zip (UI + server code + build-meta.json, zero secrets)
  app.get('/api/mac/update-bundle.zip', (req: Request, res: Response) => {
    try {
      const zipBuffer = buildMacUpdateBundleZipBuffer(__dirname, getBaseUrl(req));
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="telemount-update.zip"');
      res.setHeader('Content-Length', String(zipBuffer.length));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(zipBuffer);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to package TeleMount update bundle.';
      res.status(500).json({ error: msg });
    }
  });

  // Check whether a newer build is available (works for both Mac Desktop App & Web App)
  app.get('/api/mac/check-update', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    const local = getCurrentServerBuildMeta(req);

    if (!IS_MAC_DESKTOP_MODE) {
      res.json({
        desktopMode: false,
        currentVersion: local.version,
        currentBuildId: local.buildId,
        currentBuiltAt: local.builtAt,
        latestVersion: local.version,
        latestBuildId: local.buildId,
        latestBuiltAt: local.builtAt,
        updateAvailable: false,
        updateServerUrl: getBaseUrl(req),
      });
      return;
    }

    const overrideUrl = normalizeUpdateServerUrl(
      typeof req.query.serverUrl === 'string' ? req.query.serverUrl : undefined
    );
    const updateServerUrl = overrideUrl || getConfiguredUpdateServerUrl();
    if (!updateServerUrl) {
      res.json({
        desktopMode: true,
        currentVersion: local.version,
        currentBuildId: local.buildId,
        currentBuiltAt: local.builtAt,
        latestVersion: local.version,
        latestBuildId: local.buildId,
        latestBuiltAt: local.builtAt,
        updateAvailable: false,
        updateServerUrl: null,
        error: 'Update server URL is not set yet. Enter your TeleMount server URL to check for updates.',
      });
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    try {
      const upstream = await fetch(`${updateServerUrl}/api/app/version`, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      });
      if (!upstream.ok) {
        throw new Error(`Update server responded with HTTP ${upstream.status}`);
      }
      const remote = (await upstream.json()) as {
        version?: string;
        buildId?: string;
        builtAt?: string;
      };
      if (!remote || typeof remote.buildId !== 'string' || !remote.buildId) {
        throw new Error('Update server returned an invalid version manifest.');
      }
      const updateAvailable = remote.buildId !== local.buildId;
      res.json({
        desktopMode: true,
        currentVersion: local.version,
        currentBuildId: local.buildId,
        currentBuiltAt: local.builtAt,
        latestVersion: remote.version || local.version,
        latestBuildId: remote.buildId,
        latestBuiltAt: remote.builtAt || local.builtAt,
        updateAvailable,
        updateServerUrl,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to contact update server.';
      res.json({
        desktopMode: true,
        currentVersion: local.version,
        currentBuildId: local.buildId,
        currentBuiltAt: local.builtAt,
        latestVersion: local.version,
        latestBuildId: local.buildId,
        latestBuiltAt: local.builtAt,
        updateAvailable: false,
        updateServerUrl,
        error: msg,
      });
    } finally {
      clearTimeout(timer);
    }
  });

  // Save custom update server URL in ~/.telemount-mac/update-source.json (Mac Desktop Mode)
  app.post('/api/mac/update-source', async (req: Request, res: Response) => {
    if (!IS_MAC_DESKTOP_MODE) {
      res.status(400).json({ error: 'Only available in the macOS desktop app.' });
      return;
    }
    if (!verifyCsrfForCookieMutation(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
    const raw = typeof req.body?.serverUrl === 'string' ? req.body.serverUrl : '';
    const normalized = normalizeUpdateServerUrl(raw);
    if (!normalized) {
      res.status(400).json({ error: 'Please enter a valid https:// (or localhost) TeleMount server URL.' });
      return;
    }
    await fs.promises.mkdir(DESKTOP_DATA_DIR, { recursive: true, mode: 0o700 });
    await fs.promises.writeFile(
      UPDATE_SOURCE_FILE,
      JSON.stringify({ serverUrl: normalized, updatedAt: new Date().toISOString() }, null, 2),
      { encoding: 'utf8', mode: 0o600 }
    );
    res.json({ ok: true, updateServerUrl: normalized });
  });

  // Download & apply an in-place update inside ~/.telemount-mac/app without uninstalling or losing login/data
  let updateApplyInFlight = false;
  app.post('/api/mac/apply-update', async (req: Request, res: Response) => {
    if (!IS_MAC_DESKTOP_MODE) {
      res.status(400).json({ error: 'In-place app updates are handled in the macOS desktop app.' });
      return;
    }
    if (!verifyCsrfForCookieMutation(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
    if (updateApplyInFlight) {
      res.status(409).json({ error: 'An update is already being installed.' });
      return;
    }

    const overrideUrl = normalizeUpdateServerUrl(
      typeof req.body?.serverUrl === 'string' ? req.body.serverUrl : undefined
    );
    const updateServerUrl = overrideUrl || getConfiguredUpdateServerUrl();
    if (!updateServerUrl) {
      res.status(400).json({ error: 'Update server URL is not configured.' });
      return;
    }

    updateApplyInFlight = true;
    const stagingDir = path.resolve(DESKTOP_DATA_DIR, `update-staging-${Date.now()}`);
    const zipPath = path.resolve(DESKTOP_DATA_DIR, `update-bundle-${Date.now()}.zip`);

    try {
      await fs.promises.mkdir(DESKTOP_DATA_DIR, { recursive: true, mode: 0o700 });

      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 45000);
      let zipBuffer: Buffer;
      try {
        const resp = await fetch(`${updateServerUrl}/api/mac/update-bundle.zip`, {
          signal: controller.signal,
          headers: { 'Cache-Control': 'no-cache' },
        });
        if (!resp.ok) {
          throw new Error(`Failed to download update bundle (HTTP ${resp.status}).`);
        }
        zipBuffer = Buffer.from(await resp.arrayBuffer());
      } finally {
        clearTimeout(timeout);
      }

      if (zipBuffer.length < 1024) {
        throw new Error('Downloaded update bundle appears incomplete.');
      }

      await fs.promises.writeFile(zipPath, zipBuffer);
      // Verify archive integrity before touching the live app directory
      await execFileAsync(MAC_BIN.unzip, ['-t', zipPath], 15000);
      await fs.promises.mkdir(stagingDir, { recursive: true });
      await execFileAsync(MAC_BIN.unzip, ['-oq', zipPath, '-d', stagingDir], 20000);

      // Sanity-check critical files exist in extracted bundle
      const stagedServer = path.join(stagingDir, 'server.ts');
      const stagedDist = path.join(stagingDir, 'dist', 'index.html');
      if (!fs.existsSync(stagedServer) || !fs.existsSync(stagedDist)) {
        throw new Error('Update package is missing required application files.');
      }

      // Preserve the configured update server URL inside staged build-meta.json
      const stagedMetaPath = path.join(stagingDir, 'build-meta.json');
      let updatedVersion = '2.2.0';
      let updatedBuildId = '';
      if (fs.existsSync(stagedMetaPath)) {
        try {
          const meta = JSON.parse(await fs.promises.readFile(stagedMetaPath, 'utf8')) as {
            version?: string;
            buildId?: string;
            builtAt?: string;
            updateServerUrl?: string;
          };
          updatedVersion = meta.version || updatedVersion;
          updatedBuildId = meta.buildId || '';
          meta.updateServerUrl = updateServerUrl;
          await fs.promises.writeFile(stagedMetaPath, JSON.stringify(meta, null, 2), 'utf8');
        } catch {
          // Non-fatal
        }
      }

      // Refresh runtime node_modules ONLY if package.json dependencies changed
      const runtimeDir = path.resolve(DESKTOP_DATA_DIR, 'runtime');
      const stagedPkgPath = path.join(stagingDir, 'package.json');
      const runtimePkgPath = path.join(runtimeDir, 'package.json');
      if (fs.existsSync(stagedPkgPath)) {
        const nextPkg = await fs.promises.readFile(stagedPkgPath, 'utf8');
        const prevPkg = fs.existsSync(runtimePkgPath)
          ? await fs.promises.readFile(runtimePkgPath, 'utf8')
          : '';
        if (nextPkg.trim() !== prevPkg.trim()) {
          await fs.promises.mkdir(runtimeDir, { recursive: true });
          await fs.promises.writeFile(runtimePkgPath, nextPkg, 'utf8');
          await execFileAsync(
            MAC_BIN.npm,
            ['--prefix', runtimeDir, 'install', '--no-audit', '--no-fund', '--legacy-peer-deps'],
            120000
          );
        }
      }

      // Apply update files into active ~/.telemount-mac/app (preserving node_modules symlink & user credentials/sessions)
      const workAppDir = path.resolve(DESKTOP_DATA_DIR, 'app');
      const replaceTarget = async (destRoot: string) => {
        for (const sub of ['dist', 'server', 'scripts', 'src']) {
          const srcSub = path.join(stagingDir, sub);
          const dstSub = path.join(destRoot, sub);
          if (fs.existsSync(srcSub)) {
            await fs.promises.rm(dstSub, { recursive: true, force: true });
            await fs.promises.cp(srcSub, dstSub, { recursive: true });
          }
        }
        for (const relFile of ['server.ts', 'tsconfig.json', 'package.json', 'build-meta.json']) {
          const srcFile = path.join(stagingDir, relFile);
          if (fs.existsSync(srcFile)) {
            await fs.promises.copyFile(srcFile, path.join(destRoot, relFile));
          }
        }
      };

      await fs.promises.mkdir(workAppDir, { recursive: true });
      await replaceTarget(workAppDir);

      // Best-effort mirror into TeleMount.app/Contents/Resources/app when writable (never fatal if in read-only DMG)
      const bundleDir = process.env.TELEMOUNT_APP_BUNDLE_DIR?.trim();
      if (bundleDir && fs.existsSync(bundleDir)) {
        await replaceTarget(bundleDir).catch(() => undefined);
      }

      // Persist the working update server URL so future update checks always use it
      await fs.promises.writeFile(
        UPDATE_SOURCE_FILE,
        JSON.stringify({ serverUrl: updateServerUrl, updatedAt: new Date().toISOString() }, null, 2),
        { encoding: 'utf8', mode: 0o600 }
      );

      res.json({
        ok: true,
        updatedVersion,
        updatedBuildId,
        restarting: true,
      });

      // Trigger supervised in-place restart (exit code 42 is caught by TeleMount.app launcher loop)
      setTimeout(() => {
        void unmountDesktopFinderDriveAsync()
          .catch(() => undefined)
          .finally(() => {
            process.exit(42);
          });
      }, 350);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to install TeleMount update.';
      res.status(500).json({ error: msg });
    } finally {
      updateApplyInFlight = false;
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      await fs.promises.rm(zipPath, { force: true }).catch(() => undefined);
    }
  });

  // Native macOS Desktop App endpoints: mount / open / unmount ~/TeleMount directly in Finder (100% async)
  app.get('/api/mac/desktop-status', requireAuth, async (_req: Request, res: Response) => {
    const activePoint = await getActiveDesktopMountPointAsync();
    res.json({
      desktopMode: IS_MAC_DESKTOP_MODE,
      mounted: activePoint !== null,
      mountPoint: activePoint || DESKTOP_MOUNT_POINT,
    });
  });

  app.post('/api/mac/desktop-mount', requireAuth, async (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    const result = await ensureDesktopFinderMounted(session, true);
    res.json(result);
  });

  app.post('/api/mac/desktop-unmount', requireAuth, async (_req: Request, res: Response) => {
    await unmountDesktopFinderDriveAsync();
    res.json({ mounted: false, mountPoint: DESKTOP_MOUNT_POINT });
  });

  // Mount Vite dev server or production static files
  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(
      '/assets',
      express.static(path.join(distDir, 'assets'), {
        maxAge: '1y',
        immutable: true,
        fallthrough: false,
      })
    );
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res, filePath) => {
          if (filePath.endsWith('.html')) {
            res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
          }
        },
      })
    );
    app.get(/(.*)/, (req, res) => {
      if (req.path.startsWith('/api/') || req.path.startsWith('/assets/')) {
        res.status(404).end();
        return;
      }
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const LISTEN_HOST = IS_MAC_DESKTOP_MODE ? '127.0.0.1' : '0.0.0.0';
  app.listen(PORT, LISTEN_HOST, () => {
    console.log(`TeleMount server listening on http://${LISTEN_HOST}:${PORT}`);
  });

  if (IS_MAC_DESKTOP_MODE) {
    let exiting = false;
    const handleExit = () => {
      if (exiting) return;
      exiting = true;
      void unmountDesktopFinderDriveAsync()
        .catch(() => undefined)
        .finally(() => process.exit(0));
    };
    process.on('SIGINT', handleExit);
    process.on('SIGTERM', handleExit);
  }
}

startServer().catch((err) => {
  console.error('Failed to start TeleMount server:', err);
  process.exit(1);
});
