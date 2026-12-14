import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Request, Response } from 'express';
import express from 'express';
import type { DriveItem } from '../src/types/drive.ts';
import {
  type ActiveSession,
  copyItemInDrive,
  createFolder,
  guessMimeType,
  resolvePlaybackMimeType,
  restoreSessionByWebDavCredentials,
  sanitizeItemName,
  streamFileFromDrive,
  updateItemMetadata,
  uploadFilePathToDrive,
  uploadFileToDrive,
} from './telegramDrive.ts';

const WEBDAV_TMP_DIR = path.resolve(os.tmpdir(), 'telemount-webdav');
const VIRTUAL_CLOUD_QUOTA_BYTES = 1099511627776; // 1 TiB virtual free space reported to macOS Finder
const MAX_MAC_DOTFILE_BYTES = 1024 * 1024; // 1 MiB cap per ephemeral AppleDouble/dotfile

interface EphemeralEntry {
  data: Buffer;
  updatedAt: string;
  mimeType: string;
  isStagedEmpty?: boolean;
  parentId?: string | null;
  leafName?: string;
}

// Per-session ephemeral store for macOS Finder dot-files (._*, .DS_Store) & 2-phase 0-byte PUT reservations
const sessionEphemeralFiles = new Map<string, Map<string, EphemeralEntry>>();

function getSessionEphemeralMap(token: string): Map<string, EphemeralEntry> {
  let map = sessionEphemeralFiles.get(token);
  if (!map) {
    map = new Map<string, EphemeralEntry>();
    sessionEphemeralFiles.set(token, map);
  }
  return map;
}

function isMacFinderMetaName(name: string): boolean {
  return (
    name.startsWith('._') ||
    name === '.DS_Store' ||
    name === '.metadata_never_index' ||
    name === '.ql_disablethumbnails' ||
    name === '.localized' ||
    name === '.TemporaryItems' ||
    name === '.Spotlight-V100' ||
    name === '.Trashes' ||
    name === '.Trash' ||
    name === '.fseventsd'
  );
}

function isVirtualNoIndexFile(segments: string[]): boolean {
  return (
    segments.length === 1 &&
    (segments[0] === '.metadata_never_index' || segments[0] === '.ql_disablethumbnails')
  );
}

function isTrashDestinationPath(segments: string[]): boolean {
  if (segments.length === 0) return false;
  const first = segments[0];
  return first === '.Trashes' || first === '.Trash';
}

function normalizeEphemeralKey(segments: string[]): string {
  return segments.map((s) => s.toLowerCase()).join('/');
}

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

function computeUsedBytes(items: DriveItem[]): number {
  let total = 0;
  for (const entry of items) {
    if (!entry.trashed && entry.type === 'file') {
      total += Math.max(0, entry.size || 0);
    }
  }
  return total;
}

function buildPropResponse(href: string, item: DriveItem | null, usedBytes = 0): string {
  const isCollection = !item || item.type === 'folder';
  const createdIso = new Date(item ? item.createdAt : Date.now()).toISOString();
  const lastModified = new Date(item ? item.updatedAt : Date.now()).toUTCString();
  const displayName = escapeXml(item ? item.name : 'TeleMount');
  const contentType = isCollection ? 'httpd/unix-directory' : escapeXml(item.mimeType || 'application/octet-stream');
  const contentLength = isCollection ? '0' : String(item.size);
  const etag = escapeXml(`"${item ? `${item.id}-${item.revision ?? 1}` : 'root'}"`);
  const quotaProps = isCollection
    ? `\n        <D:quota-available-bytes>${VIRTUAL_CLOUD_QUOTA_BYTES}</D:quota-available-bytes>\n        <D:quota-used-bytes>${usedBytes}</D:quota-used-bytes>`
    : '';

  return `  <D:response>
    <D:href>${escapeXml(isCollection && !href.endsWith('/') ? `${href}/` : href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${displayName}</D:displayname>
        <D:resourcetype>${isCollection ? '<D:collection/>' : ''}</D:resourcetype>
        <D:creationdate>${escapeXml(createdIso)}</D:creationdate>
        <D:getlastmodified>${escapeXml(lastModified)}</D:getlastmodified>
        <D:getcontenttype>${contentType}</D:getcontenttype>
        <D:getcontentlength>${contentLength}</D:getcontentlength>
        <D:getetag>${etag}</D:getetag>${quotaProps}
        <D:supportedlock>
          <D:lockentry>
            <D:lockscope><D:exclusive/></D:lockscope>
            <D:locktype><D:write/></D:locktype>
          </D:lockentry>
        </D:supportedlock>
        <D:lockdiscovery/>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

function buildEphemeralPropResponse(href: string, name: string, entry: EphemeralEntry): string {
  const createdIso = new Date(entry.updatedAt).toISOString();
  const lastModified = new Date(entry.updatedAt).toUTCString();
  const etag = escapeXml(`"eph-${entry.data.length}-${Date.parse(entry.updatedAt)}"`);

  return `  <D:response>
    <D:href>${escapeXml(href)}</D:href>
    <D:propstat>
      <D:prop>
        <D:displayname>${escapeXml(name)}</D:displayname>
        <D:resourcetype/>
        <D:creationdate>${escapeXml(createdIso)}</D:creationdate>
        <D:getlastmodified>${escapeXml(lastModified)}</D:getlastmodified>
        <D:getcontenttype>${escapeXml(entry.mimeType)}</D:getcontenttype>
        <D:getcontentlength>${entry.data.length}</D:getcontentlength>
        <D:getetag>${etag}</D:getetag>
        <D:supportedlock>
          <D:lockentry>
            <D:lockscope><D:exclusive/></D:lockscope>
            <D:locktype><D:write/></D:locktype>
          </D:lockentry>
        </D:supportedlock>
        <D:lockdiscovery/>
      </D:prop>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>`;
}

async function streamRequestToTempFile(req: Request): Promise<{ filePath: string; size: number }> {
  if (!fs.existsSync(WEBDAV_TMP_DIR)) {
    fs.mkdirSync(WEBDAV_TMP_DIR, { recursive: true });
  }
  const fileName = `${crypto.randomBytes(24).toString('hex')}.put`;
  const filePath = path.resolve(WEBDAV_TMP_DIR, fileName);
  if (!filePath.startsWith(WEBDAV_TMP_DIR + path.sep)) {
    throw new Error('Invalid WebDAV temporary path.');
  }

  if (Buffer.isBuffer(req.body)) {
    await fs.promises.writeFile(filePath, req.body);
    return { filePath, size: req.body.length };
  }

  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(filePath);
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
    });
    req.pipe(out);
    out.on('finish', () => resolve({ filePath, size }));
    out.on('error', (err) => {
      fs.promises.unlink(filePath).catch(() => undefined);
      reject(err);
    });
    req.on('error', (err) => {
      out.destroy();
      fs.promises.unlink(filePath).catch(() => undefined);
      reject(err);
    });
  });
}

async function readRequestToLimitedBuffer(req: Request, maxBytes: number): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) {
    return req.body.subarray(0, maxBytes);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      if (total < maxBytes) {
        const take = chunk.subarray(0, maxBytes - total);
        chunks.push(take);
        total += take.length;
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createWebDavRouter(): express.Router {
  const router = express.Router();

  router.use(async (req: Request, res: Response, next) => {
    if (req.method === 'OPTIONS') {
      res.setHeader('DAV', '1, 2');
      res.setHeader('MS-Author-Via', 'DAV');
      res.setHeader('Allow', 'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, PROPFIND, PROPPATCH, MOVE, COPY, LOCK, UNLOCK');
      res.status(200).end();
      return;
    }

    const creds = parseBasicAuth(req);
    const session: ActiveSession | null = creds
      ? await restoreSessionByWebDavCredentials(creds.username, creds.password)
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
    const ephemeralMap = getSessionEphemeralMap(session.token);
    const ephemeralKey = normalizeEphemeralKey(segments);
    const ephemeralEntry = segments.length > 0 ? ephemeralMap.get(ephemeralKey) : undefined;
    const isMetaFile = Boolean(leafName && isMacFinderMetaName(leafName));

    try {
      if (method === 'PROPFIND') {
        const usedBytes = computeUsedBytes(session.index.items);

        // Advertise virtual .metadata_never_index / .ql_disablethumbnails so macOS Spotlight & QuickLook never freeze Finder crawling Telegram
        if (isVirtualNoIndexFile(segments)) {
          const virtualEntry: EphemeralEntry = {
            data: Buffer.alloc(0),
            updatedAt: session.index.updatedAt || new Date().toISOString(),
            mimeType: 'application/octet-stream',
          };
          const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${buildEphemeralPropResponse(encodeHrefPath(segments), segments[0], virtualEntry)}
</D:multistatus>`;
          res.status(207).setHeader('Content-Type', 'application/xml; charset=utf-8').send(xml);
          return;
        }

        if (segments.length > 0 && !item) {
          if (ephemeralEntry && leafName) {
            const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${buildEphemeralPropResponse(encodeHrefPath(segments), leafName, ephemeralEntry)}
</D:multistatus>`;
            res.status(207).setHeader('Content-Type', 'application/xml; charset=utf-8').send(xml);
            return;
          }
          res.status(404).send('Not Found');
          return;
        }

        // Cap Depth to '0' or '1' (never 'infinity') so Finder/Spotlight cannot trigger recursive full-drive hangs
        const rawDepth = String(req.headers.depth ?? '1').trim().toLowerCase();
        const depth = rawDepth === '0' ? '0' : '1';
        const responses: string[] = [buildPropResponse(encodeHrefPath(segments), item, usedBytes)];

        if (depth !== '0' && (!item || item.type === 'folder')) {
          const parentId = item ? item.id : null;
          const children = session.index.items.filter((entry) => !entry.trashed && entry.parentId === parentId);
          for (const child of children) {
            responses.push(buildPropResponse(encodeHrefPath([...segments, child.name]), child, usedBytes));
          }
          if (segments.length === 0) {
            const noIndexEntry: EphemeralEntry = {
              data: Buffer.alloc(0),
              updatedAt: session.index.updatedAt || new Date().toISOString(),
              mimeType: 'application/octet-stream',
            };
            responses.push(buildEphemeralPropResponse('/webdav/.metadata_never_index', '.metadata_never_index', noIndexEntry));
          }
          // Include any staged 0-byte files in this folder so Finder sees them mid-copy
          const prefix = segments.length > 0 ? `${ephemeralKey}/` : '';
          for (const [k, eph] of ephemeralMap.entries()) {
            if (!eph.isStagedEmpty || !eph.leafName) continue;
            if (prefix && !k.startsWith(prefix)) continue;
            const rest = prefix ? k.slice(prefix.length) : k;
            if (!rest || rest.includes('/')) continue;
            const alreadyInDrive = children.some((c) => c.name.toLowerCase() === eph.leafName!.toLowerCase());
            if (!alreadyInDrive) {
              responses.push(buildEphemeralPropResponse(encodeHrefPath([...segments, eph.leafName]), eph.leafName, eph));
            }
          }
        }

        const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
${responses.join('\n')}
</D:multistatus>`;

        res.status(207).setHeader('Content-Type', 'application/xml; charset=utf-8').send(xml);
        return;
      }

      if (method === 'PROPPATCH') {
        const href = encodeHrefPath(segments);
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:">
  <D:response>
    <D:href>${escapeXml(href)}</D:href>
    <D:propstat>
      <D:prop/>
      <D:status>HTTP/1.1 200 OK</D:status>
    </D:propstat>
  </D:response>
</D:multistatus>`;
        res.status(207).setHeader('Content-Type', 'application/xml; charset=utf-8').send(xml);
        return;
      }

      if (method === 'HEAD') {
        if (isVirtualNoIndexFile(segments)) {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', '0');
          res.status(200).end();
          return;
        }
        if (segments.length === 0 || (item && item.type === 'folder')) {
          res.setHeader('Content-Type', 'httpd/unix-directory');
          res.status(200).end();
          return;
        }
        if (!item && ephemeralEntry) {
          res.setHeader('Accept-Ranges', 'bytes');
          res.setHeader('Content-Type', ephemeralEntry.mimeType);
          res.setHeader('Content-Length', String(ephemeralEntry.data.length));
          res.setHeader('Last-Modified', new Date(ephemeralEntry.updatedAt).toUTCString());
          res.status(200).end();
          return;
        }
        if (!item) {
          res.status(404).end();
          return;
        }
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('Content-Type', resolvePlaybackMimeType(item));
        res.setHeader('Content-Length', String(item.size));
        res.setHeader('Last-Modified', new Date(item.updatedAt).toUTCString());
        res.status(200).end();
        return;
      }

      if (method === 'GET') {
        if (isVirtualNoIndexFile(segments)) {
          res.setHeader('Content-Type', 'application/octet-stream');
          res.setHeader('Content-Length', '0');
          res.status(200).end();
          return;
        }
        if (!item && ephemeralEntry) {
          res.setHeader('Content-Type', ephemeralEntry.mimeType);
          res.setHeader('Content-Length', String(ephemeralEntry.data.length));
          res.setHeader('Last-Modified', new Date(ephemeralEntry.updatedAt).toUTCString());
          res.status(200).send(ephemeralEntry.data);
          return;
        }
        if (!item || item.type !== 'file') {
          res.status(404).send('Not Found');
          return;
        }

        // Stream directly chunk-by-chunk from Telegram with immediate abort when Finder closes probe connections
        let aborted = false;
        const markAborted = () => {
          aborted = true;
        };
        req.on('aborted', markAborted);
        res.on('close', markAborted);

        try {
          const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range : undefined;
          await streamFileFromDrive(session, item.id, {
            rangeHeader,
            isAborted: () => aborted || res.destroyed || res.writableEnded,
            onHeaders: (info) => {
              res.setHeader('Accept-Ranges', 'bytes');
              res.setHeader('X-Content-Type-Options', 'nosniff');
              res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
              res.setHeader('Last-Modified', new Date(info.item.updatedAt).toUTCString());
              res.setHeader('Content-Type', resolvePlaybackMimeType(info.item));

              if (info.status === 416) {
                res.setHeader('Content-Range', `bytes */${info.totalSize}`);
                res.status(416).end();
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
              if (info.contentLength === 0) {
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
        } finally {
          req.off('aborted', markAborted);
          res.off('close', markAborted);
        }
        return;
      }

      if (method === 'MKCOL') {
        if (isMetaFile) {
          res.status(201).end();
          return;
        }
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
        if (!leafName || (segments.length > 1 && !parent && !isMetaFile)) {
          res.status(409).send('Parent folder does not exist');
          return;
        }
        // Keep macOS Finder metadata files (._*, .DS_Store) in ephemeral memory so Finder copies never fail with Error -36
        if (isMetaFile) {
          const buf = await readRequestToLimitedBuffer(req, MAX_MAC_DOTFILE_BYTES);
          ephemeralMap.set(ephemeralKey, {
            data: buf,
            updatedAt: new Date().toISOString(),
            mimeType: 'application/octet-stream',
          });
          res.status(ephemeralEntry ? 204 : 201).end();
          return;
        }

        const { filePath, size } = await streamRequestToTempFile(req);
        try {
          const mimeType =
            (typeof req.headers['content-type'] === 'string' && req.headers['content-type']) ||
            guessMimeType(leafName);

          // macOS Finder creates a 0-byte placeholder before LOCK -> PUT actual bytes -> UNLOCK.
          // Stage new 0-byte creations briefly in memory to avoid double-uploading empty files to Telegram.
          if (size === 0 && !item) {
            ephemeralMap.set(ephemeralKey, {
              data: Buffer.alloc(0),
              updatedAt: new Date().toISOString(),
              mimeType,
              isStagedEmpty: true,
              parentId: parent ? parent.id : null,
              leafName: sanitizeItemName(leafName),
            });
            res.status(201).end();
            return;
          }

          ephemeralMap.delete(ephemeralKey);
          await uploadFilePathToDrive(
            session,
            sanitizeItemName(leafName),
            filePath,
            size,
            mimeType,
            parent ? parent.id : null,
            undefined,
            item?.type === 'file' ? item.id : undefined
          );
        } finally {
          await fs.promises.unlink(filePath).catch(() => undefined);
        }
        res.status(item ? 204 : 201).end();
        return;
      }

      if (method === 'DELETE') {
        if (!item && ephemeralEntry) {
          ephemeralMap.delete(ephemeralKey);
          res.status(204).end();
          return;
        }
        if (isMetaFile) {
          ephemeralMap.delete(ephemeralKey);
          res.status(204).end();
          return;
        }
        if (!item) {
          res.status(404).send('Not Found');
          return;
        }
        await updateItemMetadata(session, item.id, { trashed: true });
        res.status(204).end();
        return;
      }

      if (method === 'MOVE' || method === 'COPY') {
        const destinationHeader = req.headers.destination;
        if (typeof destinationHeader !== 'string') {
          res.status(400).send('Missing Destination header');
          return;
        }
        const destUrl = new URL(destinationHeader, `http://${req.headers.host || 'localhost'}`);
        const destPath = destUrl.pathname.replace(/^\/webdav\/?/, '/');
        const destSegments = getPathSegments(destPath);
        const destKey = normalizeEphemeralKey(destSegments);

        if (!item && ephemeralEntry) {
          if (method === 'MOVE') {
            ephemeralMap.delete(ephemeralKey);
          }
          ephemeralMap.set(destKey, { ...ephemeralEntry, updatedAt: new Date().toISOString() });
          res.status(201).end();
          return;
        }

        if (!item) {
          res.status(404).send('Not Found');
          return;
        }

        // Handle macOS Finder Cmd+Delete / Move to Trash (Finder sends MOVE to /.Trashes/<uid>/<name>)
        if (method === 'MOVE' && isTrashDestinationPath(destSegments)) {
          await updateItemMetadata(session, item.id, { trashed: true });
          res.status(201).end();
          return;
        }

        const destResolved = resolvePathToItem(session.index.items, destSegments);
        if (!destResolved.leafName || (destSegments.length > 1 && !destResolved.parent)) {
          res.status(409).send('Destination parent folder does not exist');
          return;
        }

        if (method === 'COPY') {
          await copyItemInDrive(
            session,
            item.id,
            destResolved.parent ? destResolved.parent.id : null,
            destResolved.leafName
          );
          res.status(201).end();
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
        // If macOS Finder created a genuinely empty file and unlocked without sending bytes, commit it cleanly now
        if (ephemeralEntry && ephemeralEntry.isStagedEmpty && ephemeralEntry.leafName && !item) {
          ephemeralMap.delete(ephemeralKey);
          await uploadFileToDrive(
            session,
            ephemeralEntry.leafName,
            Buffer.alloc(0),
            ephemeralEntry.mimeType,
            ephemeralEntry.parentId ?? null
          ).catch(() => undefined);
        }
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
