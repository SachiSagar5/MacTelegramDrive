import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  type ActiveSession,
  createFolder,
  downloadFileFromDrive,
  getSessionByToken,
  getWebDavMountInfo,
  guessMimeType,
  isTelegramConfigured,
  loadAndReconcileIndex,
  logoutSession,
  permanentlyDeleteItem,
  sanitizeItemName,
  startPhoneLogin,
  updateItemMetadata,
  uploadFileToDrive,
  verifyPhoneLogin,
} from './server/telegramDrive.ts';
import { createWebDavRouter } from './server/webdav.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 50 * 1024 * 1024, // 50 MB per upload
  },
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

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const auth = req.headers.authorization;
  const token = auth && auth.startsWith('Bearer ') ? auth.slice(7).trim() : undefined;
  const session = getSessionByToken(token);
  if (!session) {
    res.status(401).json({ error: 'Not authenticated. Please sign in with your Telegram phone number.' });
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

  // JSON parsing for API routes
  app.use('/api', express.json({ limit: '15mb' }));

  // Auth configuration check (exposes no secrets)
  app.get('/api/auth/config', (req: Request, res: Response) => {
    res.json({
      telegramConfigured: isTelegramConfigured(),
      appUrl: getBaseUrl(req),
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

      res.json({
        requiresPassword: false,
        token: result.token,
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

  app.post('/api/auth/logout', requireAuth, async (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    await logoutSession(session.token);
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

  // Create or update text/code file directly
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

  // Multipart binary file upload
  app.post('/api/drive/upload', requireAuth, upload.single('file'), async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const uploadedFile = req.file;
      if (!uploadedFile) {
        res.status(400).json({ error: 'No file provided.' });
        return;
      }
      const parentId =
        typeof req.body?.parentId === 'string' && req.body.parentId.length > 0 ? req.body.parentId : null;
      const item = await uploadFileToDrive(
        session,
        uploadedFile.originalname,
        uploadedFile.buffer,
        uploadedFile.mimetype || guessMimeType(uploadedFile.originalname),
        parentId
      );
      res.status(201).json({ item, items: session.index.items, lastSyncedAt: session.lastSyncedAt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'File upload failed.';
      res.status(400).json({ error: msg });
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

  // Download or preview raw file bytes
  app.get('/api/drive/file/:id/content', requireAuth, async (req: Request, res: Response) => {
    try {
      const session = (req as Request & { driveSession: ActiveSession }).driveSession;
      const itemId = String(req.params.id);
      const { item, buffer } = await downloadFileFromDrive(session, itemId);
      const safeFilename = sanitizeItemName(item.name).replace(/"/g, '');
      const isDownload = req.query.download === '1';

      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader('Content-Type', isDownload ? 'application/octet-stream' : item.mimeType || 'application/octet-stream');
      res.setHeader(
        'Content-Disposition',
        `${isDownload ? 'attachment' : 'inline'}; filename="${safeFilename}"`
      );
      res.send(buffer);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to download file.';
      res.status(404).json({ error: msg });
    }
  });

  // Downloadable macOS Finder .command mount script
  app.get('/api/mac/mount-script', requireAuth, (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    const mountInfo = getWebDavMountInfo(session, getBaseUrl(req));
    const parsed = new URL(mountInfo.url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      res.status(400).json({ error: 'Invalid server URL protocol.' });
      return;
    }
    const safeHost = parsed.host.replace(/[^a-zA-Z0-9.\-:]/g, '');
    const authUrl = `${parsed.protocol}//${encodeURIComponent(mountInfo.username)}:${encodeURIComponent(mountInfo.password)}@${safeHost}/webdav`;

    const script = `#!/bin/bash
set -e
MOUNT_POINT="$HOME/TeleMount"
echo "Mounting TeleMount Telegram Drive into macOS Finder..."
mkdir -p "$MOUNT_POINT"
if ! mount | grep -q "on $MOUNT_POINT "; then
  mount_webdav '${authUrl}' "$MOUNT_POINT"
fi
echo "Mounted at $MOUNT_POINT"
open "$MOUNT_POINT"
`;

    res.setHeader('Content-Type', 'application/x-sh; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="Mount-TeleMount.command"');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(script);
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
    app.use(express.static(distDir));
    app.get(/(.*)/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const PORT = Number.parseInt(process.env.PORT || '3000', 10);
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TeleMount server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start TeleMount server:', err);
  process.exit(1);
});
