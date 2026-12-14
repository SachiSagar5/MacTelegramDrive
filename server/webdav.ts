import crypto from 'crypto';
import type { Request, Response } from 'express';
import express from 'express';
import type { DriveItem } from '../src/types/drive.ts';
import {
  type ActiveSession,
  createFolder,
  downloadFileFromDrive,
  getSessionByWebDavCredentials,
  guessMimeType,
  sanitizeItemName,
  updateItemMetadata,
  uploadFileToDrive,
} from './telegramDrive.ts';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeHrefPath(segments: string[]): string {
  if (segments.length === 0) return '/webdav/';
  return `/webdav/${segments.map((s) => encodeURIComponent(s)).join('/')}`;
}

function parseBasicAuth(req: Request): { username: string; password: string } | null {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep < 0) return null;
    return {
      username: decoded.slice(0, sep),
      password: decoded.slice(sep + 1),
    };
  } catch {
    return null;
  }
}

function getPathSegments(rawPath: string): string[] {
  return rawPath
    .split('/')
    .filter(Boolean)
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
}

function resolvePathToItem(
  items: DriveItem[],
  segments: string[]
): { item: DriveItem | null; parent: DriveItem | null; leafName: string | null } {
  if (segments.length === 0) {
    return { item: null, parent: null, leafName: null };
  }

  let currentParentId: string | null = null;
  let parentItem: DriveItem | null = null;

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const match = items.find(
      (entry) =>
        !entry.trashed &&
        entry.parentId === currentParentId &&
        entry.name.toLowerCase() === segment.toLowerCase()
    );

    if (i === segments.length - 1) {
      return { item: match ?? null, parent: parentItem, leafName: segment };
    }

    if (!match || match.type !== 'folder') {
      return { item: null, parent: null, leafName: null };
    }

    parentItem = match;
    currentParentId = match.id;
  }

  return { item: null, parent: null, leafName: null };
}

function buildPropResponse(href: string, item: DriveItem | null): string {
  const isCollection = !item || item.type === 'folder';
  const lastModified = new Date(item ? item.updatedAt : Date.now()).toUTCString();
  const displayName = escapeXml(item ? item.name : 'TeleMount');
  const contentType = isCollection ? 'httpd/unix-directory' : escapeXml(item.mimeType || 'application/octet-stream');
  const contentLength = isCollection ? '' : `<D:getcontentlength>${item.size}</D:getcontentlength>`;
  const etag = escapeXml(`"${item ? `${item.id}-${item.revision ?? 1}` : 'root'}"`);

  return `  <D:response>
    <D:href>${escapeXml(isCollection && !href.endsWith('/') ? `${href}/` : href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${displayName}</D:displayname>
        <D:resourcetype>${isCollection ? '<D:collection/>' : ''}</D:resourcetype>
        <D:getlastmodified>${escapeXml(lastModified)}</D:getlastmodified>
        <D:getcontenttype>${contentType}</D:getcontenttype>
        ${contentLength}
        <D:getetag>${etag}</D:getetag>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

async function readRawBody(req: Request, maxBytes = 50 * 1024 * 1024): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) {
    return req.body;
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('File exceeds 50 MB WebDAV upload limit.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createWebDavRouter(): express.Router {
  const router = express.Router();

  router.use((req: Request, res: Response, next) => {
    if (req.method === 'OPTIONS') {
      res.setHeader('DAV', '1, 2');
      res.setHeader('MS-Author-Via', 'DAV');
      res.setHeader('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, MOVE, LOCK, UNLOCK');
      res.status(200).end();
      return;
    }

    const creds = parseBasicAuth(req);
    const session: ActiveSession | null = creds
      ? getSessionByWebDavCredentials(creds.username, creds.password)
      : null;

    if (!session) {
      res.setHeader('WWW-Authenticate', 'Basic realm="TeleMount Drive"');
      res.status(401).send('Authentication required for TeleMount WebDAV.');
      return;
    }

    (req as Request & { driveSession: ActiveSession }).driveSession = session;
    next();
  });

  router.all(/(.*)/, async (req: Request, res: Response) => {
    const session = (req as Request & { driveSession: ActiveSession }).driveSession;
    const segments = getPathSegments(req.path);
    const { item, parent, leafName } = resolvePathToItem(session.index.items, segments);
    const method = req.method.toUpperCase();

    try {
      if (method === 'PROPFIND') {
        if (segments.length > 0 && !item) {
          res.status(404).send('Not Found');
          return;
        }

        const depth = String(req.headers.depth ?? '1');
        const responses: string[] = [buildPropResponse(encodeHrefPath(segments), item)];

        if (depth !== '0' && (!item || item.type === 'folder')) {
          const parentId = item ? item.id : null;
          const children = session.index.items.filter((entry) => !entry.trashed && entry.parentId === parentId);
          for (const child of children) {
            responses.push(buildPropResponse(encodeHrefPath([...segments, child.name]), child));
          }
        }

        const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${responses.join('\n')}
</D:multistatus>`;

        res.status(207).setHeader('Content-Type', 'application/xml; charset=utf-8').send(xml);
        return;
      }

      if (method === 'GET' || method === 'HEAD') {
        if (!item || item.type !== 'file') {
          res.status(404).send('Not Found');
          return;
        }
        const { buffer } = await downloadFileFromDrive(session, item.id);
        res.setHeader('Content-Type', item.mimeType || 'application/octet-stream');
        res.setHeader('Content-Length', String(buffer.length));
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        res.setHeader('Last-Modified', new Date(item.updatedAt).toUTCString());
        if (method === 'HEAD') {
          res.status(200).end();
        } else {
          res.status(200).send(buffer);
        }
        return;
      }

      if (method === 'MKCOL') {
        if (item) {
          res.status(405).send('Already exists');
          return;
        }
        if (!leafName || (segments.length > 1 && !parent)) {
          res.status(409).send('Parent folder does not exist');
          return;
        }
        await createFolder(session, sanitizeItemName(leafName), parent ? parent.id : null);
        res.status(201).end();
        return;
      }

      if (method === 'PUT') {
        if (!leafName || (segments.length > 1 && !parent)) {
          res.status(409).send('Parent folder does not exist');
          return;
        }
        // Ignore macOS AppleDouble metadata sidecar files (._*) silently for clean Telegram channels
        if (leafName.startsWith('._') || leafName === '.DS_Store') {
          res.status(201).end();
          return;
        }
        const buffer = await readRawBody(req);
        const mimeType =
          (typeof req.headers['content-type'] === 'string' && req.headers['content-type']) ||
          guessMimeType(leafName);
        await uploadFileToDrive(
          session,
          sanitizeItemName(leafName),
          buffer,
          mimeType,
          parent ? parent.id : null,
          item?.type === 'file' ? item.id : undefined
        );
        res.status(item ? 204 : 201).end();
        return;
      }

      if (method === 'DELETE') {
        if (!item) {
          res.status(404).send('Not Found');
          return;
        }
        await updateItemMetadata(session, item.id, { trashed: true });
        res.status(204).end();
        return;
      }

      if (method === 'MOVE') {
        if (!item) {
          res.status(404).send('Not Found');
          return;
        }
        const destinationHeader = req.headers.destination;
        if (typeof destinationHeader !== 'string') {
          res.status(400).send('Missing Destination header');
          return;
        }
        const destUrl = new URL(destinationHeader, `http://${req.headers.host || 'localhost'}`);
        const destPath = destUrl.pathname.replace(/^\/webdav\/?/, '/');
        const destSegments = getPathSegments(destPath);
        const destResolved = resolvePathToItem(session.index.items, destSegments);
        if (!destResolved.leafName || (destSegments.length > 1 && !destResolved.parent)) {
          res.status(409).send('Destination parent folder does not exist');
          return;
        }
        await updateItemMetadata(session, item.id, {
          name: sanitizeItemName(destResolved.leafName),
          parentId: destResolved.parent ? destResolved.parent.id : null,
        });
        res.status(201).end();
        return;
      }

      if (method === 'LOCK') {
        const lockToken = `urn:uuid:${crypto.randomUUID()}`;
        res
          .status(200)
          .setHeader('Content-Type', 'application/xml; charset=utf-8')
          .setHeader('Lock-Token', `<${lockToken}>`)
          .send(`<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:exclusive/></D:lockscope>
      <D:depth>0</D:depth>
      <D:timeout>Second-3600</D:timeout>
      <D:locktoken><D:href>${lockToken}</D:href></D:locktoken>
    </D:activelock>
  </D:lockdiscovery>
</D:prop>`);
        return;
      }

      if (method === 'UNLOCK') {
        res.status(204).end();
        return;
      }

      res.status(405).send('Method Not Allowed');
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'WebDAV operation failed';
      res.status(500).send(message);
    }
  });

  return router;
}
