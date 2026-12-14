#!/usr/bin/env node
/**
 * TeleMount Native macOS Drive Launcher (Tele2Drive Architecture for macOS)
 *
 * Connects directly to Telegram MTProto from your Mac, indexes your private
 * "TeleMount Drive" channel (+ Saved Messages & Private Channels), automatically
 * splits files larger than 1.9 GiB into Telegram parts, and mounts a native
 * macOS Finder drive at ~/TeleMount using macOS's built-in WebDAV filesystem
 * (zero kernel extensions, zero macFUSE, zero cloud proxy issues).
 */

import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { execFile, execFileSync } from 'child_process';
import { createRequire } from 'module';
import { Api, TelegramClient, sessions, client as tgClientLib, extensions } from 'telegram';

const require = createRequire(import.meta.url);
const { ConnectionTCPFull, ConnectionTCPObfuscated } = require('telegram/network/connection');
let QRCode = null;
try {
  QRCode = require('qrcode');
} catch {
  QRCode = null;
}

const { StringSession } = sessions;
const { CustomFile } = tgClientLib.uploads;
const { PromisedNetSockets, PromisedWebSockets } = extensions;

const CONFIG_DIR = path.join(os.homedir(), '.telemount-mac');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const SESSION_FILE = path.join(CONFIG_DIR, 'session.txt');
const TEMP_DIR = path.join(os.tmpdir(), 'telemount-mac-staging');

const DRIVE_CHANNEL_TITLE = 'TeleMount Drive';
const INDEX_CAPTION_TAG = '#telemount-index-v1';
const INDEX_FILENAME = 'telemount-index.json';
const TELEGRAM_MAX_PART_BYTES = 1900 * 1024 * 1024; // 1.9 GiB safe split threshold
const VIRTUAL_QUOTA_BYTES = 1099511627776; // 1 TiB virtual quota for macOS Finder
const DEFAULT_PORT = Number.parseInt(process.env.TELEMOUNT_PORT || '4190', 10);
const MOUNT_POINT = process.env.MOUNT_POINT || path.join(os.homedir(), 'TeleMount');

const TELEGRAM_WSS_DCS = {
  1: 'pluto.web.telegram.org',
  2: 'venus.web.telegram.org',
  3: 'aurora.web.telegram.org',
  4: 'vesta.web.telegram.org',
  5: 'flora.web.telegram.org',
};

const TELEGRAM_IPV4_DCS = {
  1: '149.154.175.53',
  2: '149.154.167.51',
  3: '149.154.175.100',
  4: '149.154.167.91',
  5: '91.108.56.130',
};

const MIME_BY_EXT = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  json: 'application/json; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  ts: 'text/typescript; charset=utf-8',
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  zip: 'application/zip',
  dmg: 'application/x-apple-diskimage',
};

// ---------------- Helpers ----------------

function ensureDir(dirPath, mode = 0o700) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true, mode });
  }
}

function ask(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function sanitizeName(raw) {
  const cleaned = String(raw || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 180) || 'Untitled';
}

function guessMime(name, fallback = 'application/octet-stream') {
  const ext = String(name || '').split('.').pop()?.toLowerCase() || '';
  return MIME_BY_EXT[ext] || fallback;
}

function isMacEphemeralName(name) {
  return (
    name === '.DS_Store' ||
    name.startsWith('._') ||
    name === '.metadata_never_index' ||
    name === '.localized' ||
    name === '.TemporaryItems' ||
    name === '.Spotlight-V100' ||
    name === '.Trashes' ||
    name === '.fseventsd'
  );
}

function xmlEscape(val) {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function encodeDavPath(segments, isCollection) {
  if (segments.length === 0) return '/webdav/';
  const encoded = segments.map((s) => encodeURIComponent(s)).join('/');
  return isCollection ? `/webdav/${encoded}/` : `/webdav/${encoded}`;
}

function decodeDavSegments(rawUrlPath) {
  const clean = rawUrlPath.split('?')[0].replace(/^\/webdav\/?/, '').replace(/^\/+|\/+$/g, '');
  if (!clean) return [];
  return clean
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

function createTelegramClient(sessionString, apiId, apiHash, dcId = 2, transport = 'wss') {
  const session = new StringSession(sessionString || '');
  if (!sessionString) {
    if (transport === 'wss') {
      session.setDC(dcId, TELEGRAM_WSS_DCS[dcId] || TELEGRAM_WSS_DCS[2], 443);
    } else {
      session.setDC(dcId, TELEGRAM_IPV4_DCS[dcId] || TELEGRAM_IPV4_DCS[2], 443);
    }
  }
  const client = new TelegramClient(session, apiId, apiHash, {
    connectionRetries: 5,
    retryDelay: 1000,
    timeout: 20,
    autoReconnect: true,
    useWSS: transport === 'wss',
    connection: transport === 'wss' ? ConnectionTCPObfuscated : ConnectionTCPFull,
    networkSocket: transport === 'wss' ? PromisedWebSockets : PromisedNetSockets,
    deviceModel: 'TeleMount macOS Drive',
    systemVersion: `macOS ${os.release()}`,
    appVersion: '2.0.0',
  });
  client.setLogLevel('none');
  return client;
}

async function connectWithFallback(sessionString, apiId, apiHash) {
  let lastErr = null;
  for (const transport of ['wss', 'tcp443']) {
    const client = createTelegramClient(sessionString, apiId, apiHash, 2, transport);
    try {
      await client.connect();
      return { client, transport };
    } catch (err) {
      lastErr = err;
      await client.destroy().catch(() => undefined);
    }
  }
  throw lastErr || new Error('Unable to reach Telegram servers.');
}

// ---------------- Credentials & Auth ----------------

async function loadApiCredentials() {
  const envId = Number.parseInt(process.env.TELEGRAM_API_ID || '', 10);
  const envHash = (process.env.TELEGRAM_API_HASH || '').trim();
  if (Number.isFinite(envId) && envId > 0 && envHash) {
    return { apiId: envId, apiHash: envHash };
  }

  if (fs.existsSync(CONFIG_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (parsed.apiId && parsed.apiHash) {
        return { apiId: Number(parsed.apiId), apiHash: String(parsed.apiHash) };
      }
    } catch {
      // Prompt below
    }
  }

  console.log('\nFirst-time setup: Enter your Telegram API credentials from https://my.telegram.org/apps');
  console.log('(Stored locally on your Mac only in ~/.telemount-mac/config.json with 0600 permissions)\n');
  const idRaw = await ask('Telegram API ID: ');
  const apiId = Number.parseInt(idRaw, 10);
  const apiHash = await ask('Telegram API Hash: ');
  if (!Number.isFinite(apiId) || apiId <= 0 || !apiHash) {
    throw new Error('Valid TELEGRAM_API_ID and TELEGRAM_API_HASH are required.');
  }

  ensureDir(CONFIG_DIR, 0o700);
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ apiId, apiHash }, null, 2), { mode: 0o600 });
  return { apiId, apiHash };
}

async function signInWithQr(client, apiId, apiHash, transport) {
  let activeClient = client;
  let lastUrl = '';

  console.log('\nOpen Telegram on your phone -> Settings -> Devices -> Link Desktop Device');
  console.log('Scan the QR code below:\n');

  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const res = await activeClient.invoke(
      new Api.auth.ExportLoginToken({ apiId, apiHash, exceptIds: [] })
    );

    if (res instanceof Api.auth.LoginTokenSuccess) {
      return activeClient;
    }

    if (res instanceof Api.auth.LoginTokenMigrateTo) {
      const targetDc = res.dcId;
      const migrated = createTelegramClient('', apiId, apiHash, targetDc, transport);
      await migrated.connect();
      await activeClient.destroy().catch(() => undefined);
      activeClient = migrated;
      const imported = await activeClient.invoke(
        new Api.auth.ImportLoginToken({ token: res.token })
      );
      if (imported instanceof Api.auth.LoginTokenSuccess) {
        return activeClient;
      }
      continue;
    }

    if (res instanceof Api.auth.LoginToken) {
      const tokenB64 = Buffer.from(res.token).toString('base64url');
      const qrUrl = `tg://login?token=${tokenB64}`;
      if (qrUrl !== lastUrl) {
        lastUrl = qrUrl;
        if (QRCode) {
          const rendered = await QRCode.toString(qrUrl, { type: 'terminal', small: true });
          console.log(rendered);
        } else {
          console.log(`QR Login URI: ${qrUrl}`);
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('QR code sign-in timed out. Please re-run to try again.');
}

async function authenticateTelegram(apiId, apiHash) {
  const savedSession = fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf8').trim() : '';
  const { client: initialClient, transport } = await connectWithFallback(savedSession, apiId, apiHash);
  let client = initialClient;

  if (savedSession && (await client.checkAuthorization())) {
    const me = await client.getMe();
    console.log(`Signed in to Telegram as ${me.firstName || me.username || 'User'} (saved session).`);
    return client;
  }

  console.log('\nChoose how to sign in to Telegram:');
  console.log('  1) Scan QR code in Terminal (Fastest, recommended)');
  console.log('  2) Phone number + verification code');
  const choice = await ask('\nSelect [1 or 2] (default 1): ');

  if (choice === '2') {
    await client.start({
      phoneNumber: async () => await ask('Phone number (with country code, e.g. +1...): '),
      phoneCode: async () => await ask('Telegram verification code: '),
      password: async () => await ask('2FA Cloud Password (if enabled): '),
      onError: (err) => console.error('Telegram login error:', err.message),
    });
  } else {
    try {
      client = await signInWithQr(client, apiId, apiHash, transport);
    } catch (err) {
      const msg = String(err?.errorMessage || err?.message || '');
      if (msg.includes('SESSION_PASSWORD_NEEDED')) {
        const pwd = await ask('Enter your Telegram 2FA Cloud Password: ');
        await client.signInWithPassword({ apiId, apiHash }, {
          password: async () => pwd,
          onError: (e) => {
            throw e;
          },
        });
      } else {
        throw err;
      }
    }
  }

  ensureDir(CONFIG_DIR, 0o700);
  const newSessionStr = String(client.session.save() || '');
  fs.writeFileSync(SESSION_FILE, newSessionStr, { mode: 0o600 });
  const me = await client.getMe();
  console.log(`\nSigned in to Telegram as ${me.firstName || me.username || 'User'}.`);
  return client;
}

// ---------------- Telegram Drive Engine ----------------

class LocalTelegramDrive {
  constructor(client) {
    this.client = client;
    this.channelEntity = null;
    this.channelId = '';
    this.indexMessageId = null;
    this.index = { version: 1, updatedAt: new Date().toISOString(), items: [] };
    this.sourceEntities = new Map();
    this.ephemeralFiles = new Map();
    this.stagedPuts = new Map();
    this.writeLock = Promise.resolve();
  }

  withLock(fn) {
    const next = this.writeLock.then(fn, fn);
    this.writeLock = next.catch(() => undefined);
    return next;
  }

  async initialize() {
    const dialogs = await this.client.getDialogs({ limit: 150 });
    const existing = dialogs.find(
      (d) =>
        d.isChannel &&
        d.entity instanceof Api.Channel &&
        d.title === DRIVE_CHANNEL_TITLE &&
        !d.entity.username
    );

    if (existing?.entity) {
      this.channelEntity = existing.entity;
    } else {
      const created = await this.client.invoke(
        new Api.channels.CreateChannel({
          title: DRIVE_CHANNEL_TITLE,
          about: 'Private Telegram cloud storage drive managed by TeleMount.',
          broadcast: true,
        })
      );
      const createdChannel = created?.chats?.find((c) => c instanceof Api.Channel);
      if (!createdChannel) {
        throw new Error('Unable to create private TeleMount Drive channel.');
      }
      this.channelEntity = createdChannel;
    }

    this.channelId = String(this.channelEntity.id);
    this.sourceEntities.set(this.channelId, this.channelEntity);
    await this.syncFromTelegram();
  }

  async syncFromTelegram() {
    const messages = await this.client.getMessages(this.channelEntity, { limit: 200 });
    let loadedIndex = null;
    let indexMsgId = null;

    for (const msg of messages) {
      if (typeof msg.message === 'string' && msg.message.includes(INDEX_CAPTION_TAG) && msg.media) {
        try {
          const data = await this.client.downloadMedia(msg, {});
          if (data) {
            const parsed = JSON.parse(Buffer.from(data).toString('utf8'));
            if (parsed && Array.isArray(parsed.items)) {
              loadedIndex = parsed;
              indexMsgId = msg.id;
              break;
            }
          }
        } catch {
          // Ignore malformed older index
        }
      }
    }

    const items = loadedIndex ? loadedIndex.items.filter((it) => it && typeof it.id === 'string') : [];
    const trackedIds = new Set();
    for (const it of items) {
      if (it.telegramMessageId && (!it.telegramChatId || it.telegramChatId === this.channelId)) {
        trackedIds.add(it.telegramMessageId);
      }
      if (Array.isArray(it.parts)) {
        for (const p of it.parts) trackedIds.add(p.messageId);
      }
    }

    // Reconcile any direct uploads in the TeleMount Drive channel
    for (const msg of messages) {
      if (!msg.media || msg.id === indexMsgId || trackedIds.has(msg.id)) continue;
      if (typeof msg.message === 'string' && msg.message.includes(INDEX_CAPTION_TAG)) continue;
      const meta = this.extractMediaMeta(msg);
      if (!meta) continue;
      const ts = new Date((msg.date || Math.floor(Date.now() / 1000)) * 1000).toISOString();
      items.push({
        id: `tg_${msg.id}`,
        name: sanitizeName(meta.name),
        type: 'file',
        parentId: null,
        size: meta.size,
        mimeType: meta.mimeType,
        telegramMessageId: msg.id,
        telegramChatId: this.channelId,
        source: 'drive',
        createdAt: ts,
        updatedAt: ts,
        starred: false,
        trashed: false,
      });
    }

    // Remove previously synthesized external items before rebuilding fresh snapshot
    const driveItems = items.filter((it) => !it.source || it.source === 'drive');

    // Sync Saved Messages & Private Channels into read-only folders
    const externalItems = await this.collectExternalTelegramFolders();

    this.indexMessageId = indexMsgId;
    this.index = {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: [...driveItems, ...externalItems],
    };

    if (!loadedIndex) {
      await this.persistIndex();
    }
  }

  extractMediaMeta(msg) {
    if (!msg.media) return null;
    if (msg.media instanceof Api.MessageMediaDocument && msg.media.document instanceof Api.Document) {
      const doc = msg.media.document;
      let filename = '';
      for (const attr of doc.attributes || []) {
        if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
          filename = attr.fileName;
          break;
        }
      }
      if (!filename) filename = `file_${msg.id}`;
      return {
        name: filename,
        size: Number(doc.size || 0),
        mimeType: doc.mimeType || guessMime(filename),
      };
    }
    if (msg.media instanceof Api.MessageMediaPhoto) {
      return {
        name: `photo_${msg.id}.jpg`,
        size: 0,
        mimeType: 'image/jpeg',
      };
    }
    return null;
  }

  async collectExternalTelegramFolders() {
    const out = [];
    const nowIso = new Date().toISOString();

    // 1. Saved Messages
    try {
      const savedFolderId = 'src_saved_messages';
      const savedMsgs = await this.client.getMessages('me', { limit: 60 });
      const savedFiles = [];
      for (const msg of savedMsgs) {
        const meta = this.extractMediaMeta(msg);
        if (!meta) continue;
        const ts = new Date((msg.date || Math.floor(Date.now() / 1000)) * 1000).toISOString();
        savedFiles.push({
          id: `saved_${msg.id}`,
          name: sanitizeName(meta.name),
          type: 'file',
          parentId: savedFolderId,
          size: meta.size,
          mimeType: meta.mimeType,
          telegramMessageId: msg.id,
          telegramChatId: 'me',
          source: 'saved-messages',
          readOnly: true,
          createdAt: ts,
          updatedAt: ts,
          starred: false,
          trashed: false,
        });
      }
      if (savedFiles.length > 0) {
        out.push({
          id: savedFolderId,
          name: 'Saved Messages',
          type: 'folder',
          parentId: null,
          size: 0,
          mimeType: 'inode/directory',
          source: 'saved-messages',
          readOnly: true,
          createdAt: nowIso,
          updatedAt: nowIso,
          starred: false,
          trashed: false,
        });
        out.push(...savedFiles);
      }
    } catch {
      // Non-fatal
    }

    // 2. Existing Private Channels
    try {
      const dialogs = await this.client.getDialogs({ limit: 80 });
      const privateChannels = dialogs.filter(
        (d) =>
          d.isChannel &&
          d.entity instanceof Api.Channel &&
          !d.entity.username &&
          String(d.entity.id) !== this.channelId
      );

      if (privateChannels.length > 0) {
        const containerId = 'src_private_channels';
        const channelFolders = [];
        for (const dialog of privateChannels.slice(0, 15)) {
          const chId = String(dialog.entity.id);
          this.sourceEntities.set(chId, dialog.entity);
          const msgs = await this.client.getMessages(dialog.entity, { limit: 40 });
          const chFolderId = `src_ch_${chId}`;
          const files = [];
          for (const msg of msgs) {
            const meta = this.extractMediaMeta(msg);
            if (!meta) continue;
            const ts = new Date((msg.date || Math.floor(Date.now() / 1000)) * 1000).toISOString();
            files.push({
              id: `ch_${chId}_${msg.id}`,
              name: sanitizeName(meta.name),
              type: 'file',
              parentId: chFolderId,
              size: meta.size,
              mimeType: meta.mimeType,
              telegramMessageId: msg.id,
              telegramChatId: chId,
              source: 'private-channel',
              readOnly: true,
              createdAt: ts,
              updatedAt: ts,
              starred: false,
              trashed: false,
            });
          }
          if (files.length > 0) {
            channelFolders.push({
              id: chFolderId,
              name: sanitizeName(dialog.title || `Channel ${chId}`),
              type: 'folder',
              parentId: containerId,
              size: 0,
              mimeType: 'inode/directory',
              source: 'private-channel',
              readOnly: true,
              createdAt: nowIso,
              updatedAt: nowIso,
              starred: false,
              trashed: false,
            });
            channelFolders.push(...files);
          }
        }
        if (channelFolders.length > 0) {
          out.push({
            id: containerId,
            name: 'Private Channels',
            type: 'folder',
            parentId: null,
            size: 0,
            mimeType: 'inode/directory',
            source: 'private-channel',
            readOnly: true,
            createdAt: nowIso,
            updatedAt: nowIso,
            starred: false,
            trashed: false,
          });
          out.push(...channelFolders);
        }
      }
    } catch {
      // Non-fatal
    }

    return out;
  }

  async persistIndex() {
    const driveOnly = this.index.items.filter((it) => !it.source || it.source === 'drive');
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      items: driveOnly,
    };
    const buf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
    const customFile = new CustomFile(INDEX_FILENAME, buf.length, '', buf);
    const uploaded = await this.client.sendFile(this.channelEntity, {
      file: customFile,
      caption: INDEX_CAPTION_TAG,
      forceDocument: true,
    });

    const oldId = this.indexMessageId;
    this.indexMessageId = uploaded.id;
    if (oldId && oldId !== uploaded.id) {
      await this.client.deleteMessages(this.channelEntity, [oldId], { revoke: true }).catch(() => undefined);
    }
  }

  getActiveItems() {
    return this.index.items.filter((it) => !it.trashed);
  }

  resolvePath(segments) {
    if (segments.length === 0) return { isRoot: true, item: null };
    let parentId = null;
    let current = null;
    for (const seg of segments) {
      current =
        this.index.items.find(
          (it) => !it.trashed && it.parentId === parentId && it.name === seg
        ) || null;
      if (!current) return { isRoot: false, item: null };
      parentId = current.id;
    }
    return { isRoot: false, item: current };
  }

  getChildren(parentId) {
    return this.index.items.filter((it) => !it.trashed && it.parentId === parentId);
  }

  resolveEntity(chatId) {
    if (!chatId || chatId === this.channelId) return this.channelEntity;
    if (chatId === 'me') return 'me';
    return this.sourceEntities.get(chatId) || this.channelEntity;
  }

  async createFolder(name, parentId) {
    return this.withLock(async () => {
      const safe = sanitizeName(name);
      const existing = this.index.items.find(
        (it) => !it.trashed && it.parentId === parentId && it.name === safe
      );
      if (existing && existing.type === 'folder') return existing;
      const now = new Date().toISOString();
      const folder = {
        id: `fld_${crypto.randomBytes(6).toString('hex')}`,
        name: safe,
        type: 'folder',
        parentId,
        size: 0,
        mimeType: 'inode/directory',
        source: 'drive',
        createdAt: now,
        updatedAt: now,
        starred: false,
        trashed: false,
      };
      this.index.items.push(folder);
      await this.persistIndex();
      return folder;
    });
  }

  async extractSliceToTemp(sourcePath, start, length, partIdx) {
    ensureDir(TEMP_DIR, 0o700);
    const slicePath = path.join(TEMP_DIR, `part_${Date.now()}_${partIdx}_${crypto.randomBytes(4).toString('hex')}.bin`);
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(sourcePath, { start, end: start + length - 1 });
      const ws = fs.createWriteStream(slicePath);
      rs.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', resolve);
      rs.pipe(ws);
    });
    return slicePath;
  }

  async uploadFileFromPath(fileName, filePath, fileSize, parentId, replaceItemId = null) {
    const safeName = sanitizeName(fileName);
    const mimeType = guessMime(safeName);

    let messageId;
    let parts;

    if (fileSize === 0) {
      const placeholder = Buffer.from(' ', 'utf8');
      const uploaded = await this.client.sendFile(this.channelEntity, {
        file: new CustomFile(safeName, placeholder.length, '', placeholder),
        forceDocument: true,
        caption: safeName,
      });
      messageId = uploaded.id;
    } else if (fileSize <= TELEGRAM_MAX_PART_BYTES) {
      const uploaded = await this.client.sendFile(this.channelEntity, {
        file: new CustomFile(safeName, fileSize, filePath),
        forceDocument: true,
        caption: safeName,
        workers: 4,
      });
      messageId = uploaded.id;
    } else {
      // Tele2Drive-style automatic >1.9 GiB multi-part Telegram chunking
      const totalParts = Math.ceil(fileSize / TELEGRAM_MAX_PART_BYTES);
      parts = [];
      let offset = 0;
      for (let i = 0; i < totalParts; i++) {
        const partLen = Math.min(TELEGRAM_MAX_PART_BYTES, fileSize - offset);
        const partName = `${safeName}.part${String(i + 1).padStart(3, '0')}`;
        const slicePath = await this.extractSliceToTemp(filePath, offset, partLen, i);
        try {
          console.log(`  Uploading ${safeName} part ${i + 1}/${totalParts} (${(partLen / 1048576).toFixed(1)} MB)...`);
          const uploaded = await this.client.sendFile(this.channelEntity, {
            file: new CustomFile(partName, partLen, slicePath),
            forceDocument: true,
            caption: `${safeName} (part ${i + 1}/${totalParts})`,
            workers: 4,
          });
          parts.push({ messageId: uploaded.id, size: partLen, offset });
        } finally {
          await fs.promises.unlink(slicePath).catch(() => undefined);
        }
        offset += partLen;
      }
      messageId = parts[0].messageId;
    }

    return this.withLock(async () => {
      const now = new Date().toISOString();
      const target =
        (replaceItemId && this.index.items.find((it) => it.id === replaceItemId)) ||
        this.index.items.find(
          (it) => !it.trashed && it.type === 'file' && it.parentId === parentId && it.name === safeName
        );

      if (target) {
        const staleIds = [];
        if (Array.isArray(target.parts) && target.parts.length > 0) {
          staleIds.push(...target.parts.map((p) => p.messageId));
        } else if (target.telegramMessageId) {
          staleIds.push(target.telegramMessageId);
        }
        const newIds = new Set(parts ? parts.map((p) => p.messageId) : [messageId]);
        const toDelete = staleIds.filter((id) => !newIds.has(id));
        if (toDelete.length > 0) {
          await this.client.deleteMessages(this.channelEntity, toDelete, { revoke: true }).catch(() => undefined);
        }

        target.name = safeName;
        target.size = fileSize;
        target.mimeType = mimeType;
        target.telegramMessageId = messageId;
        target.telegramChatId = this.channelId;
        target.parts = parts;
        target.updatedAt = now;
        await this.persistIndex();
        return target;
      }

      const item = {
        id: `fil_${crypto.randomBytes(6).toString('hex')}`,
        name: safeName,
        type: 'file',
        parentId,
        size: fileSize,
        mimeType,
        telegramMessageId: messageId,
        telegramChatId: this.channelId,
        parts,
        source: 'drive',
        createdAt: now,
        updatedAt: now,
        starred: false,
        trashed: false,
      };
      this.index.items.push(item);
      await this.persistIndex();
      return item;
    });
  }

  async moveOrRename(itemId, newParentId, newName) {
    return this.withLock(async () => {
      const item = this.index.items.find((it) => it.id === itemId);
      if (!item || item.readOnly) throw new Error('Item cannot be modified.');
      item.parentId = newParentId;
      item.name = sanitizeName(newName);
      item.updatedAt = new Date().toISOString();
      await this.persistIndex();
      return item;
    });
  }

  async copyItem(sourceId, targetParentId, newName) {
    return this.withLock(async () => {
      const source = this.index.items.find((it) => it.id === sourceId && !it.trashed);
      if (!source) throw new Error('Source item not found.');
      const now = new Date().toISOString();
      const safeName = sanitizeName(newName);

      if (source.type === 'folder') {
        const folder = {
          id: `fld_${crypto.randomBytes(6).toString('hex')}`,
          name: safeName,
          type: 'folder',
          parentId: targetParentId,
          size: 0,
          mimeType: 'inode/directory',
          source: 'drive',
          createdAt: now,
          updatedAt: now,
          starred: false,
          trashed: false,
        };
        this.index.items.push(folder);
        await this.persistIndex();
        return folder;
      }

      const clone = {
        ...source,
        id: `fil_${crypto.randomBytes(6).toString('hex')}`,
        name: safeName,
        parentId: targetParentId,
        source: 'drive',
        readOnly: false,
        createdAt: now,
        updatedAt: now,
      };
      this.index.items.push(clone);
      await this.persistIndex();
      return clone;
    });
  }

  async deleteItem(itemId) {
    return this.withLock(async () => {
      const root = this.index.items.find((it) => it.id === itemId);
      if (!root || root.readOnly) throw new Error('Item cannot be deleted.');

      const idsToRemove = new Set([itemId]);
      let added = true;
      while (added) {
        added = false;
        for (const it of this.index.items) {
          if (it.parentId && idsToRemove.has(it.parentId) && !idsToRemove.has(it.id)) {
            idsToRemove.add(it.id);
            added = true;
          }
        }
      }

      const msgIds = [];
      for (const it of this.index.items) {
        if (!idsToRemove.has(it.id)) continue;
        if (Array.isArray(it.parts) && it.parts.length > 0) {
          msgIds.push(...it.parts.map((p) => p.messageId));
        } else if (it.telegramMessageId && (!it.telegramChatId || it.telegramChatId === this.channelId)) {
          msgIds.push(it.telegramMessageId);
        }
      }

      this.index.items = this.index.items.filter((it) => !idsToRemove.has(it.id));
      await this.persistIndex();

      // Only delete messages not still referenced by copied clones
      const stillReferenced = new Set();
      for (const it of this.index.items) {
        if (it.telegramMessageId) stillReferenced.add(it.telegramMessageId);
        if (Array.isArray(it.parts)) {
          for (const p of it.parts) stillReferenced.add(p.messageId);
        }
      }
      const unreferenced = msgIds.filter((id) => !stillReferenced.has(id));
      if (unreferenced.length > 0) {
        await this.client.deleteMessages(this.channelEntity, unreferenced, { revoke: true }).catch(() => undefined);
      }
    });
  }

  async streamItemRangeToResponse(item, res, start, end) {
    const entity = this.resolveEntity(item.telegramChatId);
    const totalSize = item.size || 0;

    if (totalSize === 0) {
      res.end();
      return;
    }

    const parts =
      Array.isArray(item.parts) && item.parts.length > 0
        ? item.parts
        : [{ messageId: item.telegramMessageId, size: totalSize, offset: 0 }];

    let cursor = start;
    while (cursor <= end) {
      const part = parts.find((p) => cursor >= p.offset && cursor < p.offset + p.size);
      if (!part) break;

      const msgs = await this.client.getMessages(entity, { ids: [part.messageId] });
      const msg = msgs[0];
      if (!msg || !msg.media) break;

      const localStart = cursor - part.offset;
      const localEnd = Math.min(part.size - 1, end - part.offset);
      const localNeed = localEnd - localStart + 1;

      const align = 4096;
      const alignedOffset = Math.floor(localStart / align) * align;
      let skipBytes = localStart - alignedOffset;
      let written = 0;

      for await (const rawChunk of this.client.iterDownload({
        file: msg.media,
        offset: BigInt(alignedOffset),
        requestSize: 512 * 1024,
      })) {
        let buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        if (skipBytes > 0) {
          if (buf.length <= skipBytes) {
            skipBytes -= buf.length;
            continue;
          }
          buf = buf.subarray(skipBytes);
          skipBytes = 0;
        }
        const remaining = localNeed - written;
        if (buf.length > remaining) {
          buf = buf.subarray(0, remaining);
        }
        if (buf.length > 0) {
          if (!res.write(buf)) {
            await new Promise((resolve) => res.once('drain', resolve));
          }
          written += buf.length;
        }
        if (written >= localNeed) break;
      }

      if (written === 0) break;
      cursor += written;
    }
    res.end();
  }
}

// ---------------- macOS-Hardened RFC 4918 WebDAV Server ----------------

function buildPropResponse(href, name, isCollection, size, updatedAt, mimeType, usedBytes = 0) {
  const safeDate = new Date(updatedAt || Date.now()).toUTCString();
  const etag = `"${crypto.createHash('md5').update(`${href}:${size}:${updatedAt}`).digest('hex')}"`;
  const quotaProps = isCollection
    ? `<D:quota-available-bytes>${VIRTUAL_QUOTA_BYTES}</D:quota-available-bytes><D:quota-used-bytes>${usedBytes}</D:quota-used-bytes>`
    : '';
  return `<D:response>
  <D:href>${xmlEscape(href)}</D:href>
  <D:propstat>
    <D:prop>
      <D:displayname>${xmlEscape(name)}</D:displayname>
      <D:getlastmodified>${xmlEscape(safeDate)}</D:getlastmodified>
      <D:creationdate>${xmlEscape(new Date(updatedAt || Date.now()).toISOString())}</D:creationdate>
      <D:getetag>${xmlEscape(etag)}</D:getetag>
      ${isCollection ? '<D:resourcetype><D:collection/></D:resourcetype>' : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength><D:getcontenttype>${xmlEscape(mimeType || 'application/octet-stream')}</D:getcontenttype>`}
      ${quotaProps}
      <D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>
    </D:prop>
    <D:status>HTTP/1.1 200 OK</D:status>
  </D:propstat>
</D:response>`;
}

function createLocalWebDavServer(drive, authUser, authPass) {
  const expectedAuth = `Basic ${Buffer.from(`${authUser}:${authPass}`).toString('base64')}`;

  return http.createServer(async (req, res) => {
    try {
      const method = (req.method || 'GET').toUpperCase();
      res.setHeader('DAV', '1, 2');
      res.setHeader('MS-Author-Via', 'DAV');
      res.setHeader(
        'Allow',
        'OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND, PROPPATCH, LOCK, UNLOCK'
      );

      if (method === 'OPTIONS') {
        res.writeHead(200);
        res.end();
        return;
      }

      const authHeader = req.headers.authorization || '';
      if (authHeader !== expectedAuth) {
        res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="TeleMount Local Drive"' });
        res.end('Authentication required');
        return;
      }

      const rawPath = req.url || '/webdav/';
      const segments = decodeDavSegments(rawPath);
      const key = segments.join('/');
      const leafName = segments[segments.length - 1] || '';
      const isEphemeral = Boolean(leafName && isMacEphemeralName(leafName));

      // ---- PROPFIND ----
      if (method === 'PROPFIND') {
        const depth = String(req.headers.depth ?? '1');

        if (isEphemeral) {
          const eph = drive.ephemeralFiles.get(key);
          if (!eph) {
            res.writeHead(404);
            res.end();
            return;
          }
          const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${buildPropResponse(
            encodeDavPath(segments, false),
            leafName,
            false,
            eph.buffer.length,
            eph.updatedAt,
            'application/octet-stream'
          )}</D:multistatus>`;
          res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
          res.end(xml);
          return;
        }

        const resolved = drive.resolvePath(segments);
        if (!resolved.isRoot && !resolved.item) {
          const staged = drive.stagedPuts.get(key);
          if (staged) {
            const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${buildPropResponse(
              encodeDavPath(segments, false),
              leafName,
              false,
              0,
              staged.createdAt,
              guessMime(leafName)
            )}</D:multistatus>`;
            res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
            res.end(xml);
            return;
          }
          res.writeHead(404);
          res.end();
          return;
        }

        const usedBytes = drive
          .getActiveItems()
          .reduce((acc, it) => acc + (it.type === 'file' ? it.size || 0 : 0), 0);

        const responses = [];
        if (resolved.isRoot) {
          responses.push(
            buildPropResponse('/webdav/', 'TeleMount', true, 0, drive.index.updatedAt, 'inode/directory', usedBytes)
          );
          if (depth !== '0') {
            for (const child of drive.getChildren(null)) {
              responses.push(
                buildPropResponse(
                  encodeDavPath([child.name], child.type === 'folder'),
                  child.name,
                  child.type === 'folder',
                  child.size || 0,
                  child.updatedAt,
                  child.mimeType,
                  usedBytes
                )
              );
            }
          }
        } else {
          const item = resolved.item;
          responses.push(
            buildPropResponse(
              encodeDavPath(segments, item.type === 'folder'),
              item.name,
              item.type === 'folder',
              item.size || 0,
              item.updatedAt,
              item.mimeType,
              usedBytes
            )
          );
          if (item.type === 'folder' && depth !== '0') {
            for (const child of drive.getChildren(item.id)) {
              responses.push(
                buildPropResponse(
                  encodeDavPath([...segments, child.name], child.type === 'folder'),
                  child.name,
                  child.type === 'folder',
                  child.size || 0,
                  child.updatedAt,
                  child.mimeType,
                  usedBytes
                )
              );
            }
          }
        }

        const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${responses.join('')}</D:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      // ---- GET / HEAD ----
      if (method === 'GET' || method === 'HEAD') {
        if (isEphemeral) {
          const eph = drive.ephemeralFiles.get(key);
          if (!eph) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(eph.buffer.length),
            'Accept-Ranges': 'bytes',
          });
          res.end(method === 'HEAD' ? undefined : eph.buffer);
          return;
        }

        const resolved = drive.resolvePath(segments);
        if (!resolved.item || resolved.item.type !== 'file') {
          res.writeHead(resolved.isRoot || resolved.item?.type === 'folder' ? 200 : 404);
          res.end();
          return;
        }

        const item = resolved.item;
        const totalSize = item.size || 0;
        const rangeHeader = req.headers.range;

        if (method === 'HEAD') {
          res.writeHead(200, {
            'Content-Type': item.mimeType || 'application/octet-stream',
            'Content-Length': String(totalSize),
            'Accept-Ranges': 'bytes',
            'Last-Modified': new Date(item.updatedAt).toUTCString(),
          });
          res.end();
          return;
        }

        let start = 0;
        let end = Math.max(0, totalSize - 1);
        let statusCode = 200;

        if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=') && totalSize > 0) {
          const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
          if (match) {
            start = Math.min(Number.parseInt(match[1], 10), totalSize - 1);
            end = match[2] ? Math.min(Number.parseInt(match[2], 10), totalSize - 1) : totalSize - 1;
            if (start <= end) {
              statusCode = 206;
            }
          }
        }

        const contentLength = totalSize === 0 ? 0 : end - start + 1;
        const headers = {
          'Content-Type': item.mimeType || 'application/octet-stream',
          'Content-Length': String(contentLength),
          'Accept-Ranges': 'bytes',
          'Last-Modified': new Date(item.updatedAt).toUTCString(),
        };
        if (statusCode === 206) {
          headers['Content-Range'] = `bytes ${start}-${end}/${totalSize}`;
        }

        res.writeHead(statusCode, headers);
        await drive.streamItemRangeToResponse(item, res, start, end);
        return;
      }

      // ---- PUT ----
      if (method === 'PUT') {
        if (segments.length === 0) {
          res.writeHead(405);
          res.end();
          return;
        }

        if (isEphemeral) {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          drive.ephemeralFiles.set(key, {
            buffer: Buffer.concat(chunks),
            updatedAt: new Date().toISOString(),
          });
          res.writeHead(201);
          res.end();
          return;
        }

        const parentSegs = segments.slice(0, -1);
        const parentResolved = drive.resolvePath(parentSegs);
        if (!parentResolved.isRoot && (!parentResolved.item || parentResolved.item.type !== 'folder')) {
          res.writeHead(409);
          res.end();
          return;
        }
        if (parentResolved.item?.readOnly) {
          res.writeHead(403);
          res.end();
          return;
        }

        const parentId = parentResolved.isRoot ? null : parentResolved.item.id;
        const existing = drive.resolvePath(segments).item;
        if (existing?.readOnly) {
          res.writeHead(403);
          res.end();
          return;
        }

        // Stream request body straight to disk so multi-GB files never exhaust RAM
        ensureDir(TEMP_DIR, 0o700);
        const tmpFile = path.join(TEMP_DIR, `put_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.bin`);
        let byteCount = 0;
        try {
          await new Promise((resolve, reject) => {
            const ws = fs.createWriteStream(tmpFile);
            req.on('data', (chunk) => {
              byteCount += chunk.length;
            });
            req.on('error', reject);
            ws.on('error', reject);
            ws.on('finish', resolve);
            req.pipe(ws);
          });

          // macOS Finder 2-phase PUT optimization: stage initial 0-byte placeholder
          const hasTransferEncoding = Boolean(req.headers['transfer-encoding']);
          if (byteCount === 0 && !existing && !hasTransferEncoding) {
            drive.stagedPuts.set(key, {
              parentId,
              name: leafName,
              createdAt: new Date().toISOString(),
            });
            res.writeHead(201);
            res.end();
            return;
          }

          drive.stagedPuts.delete(key);
          console.log(`Syncing upload to Telegram: ${leafName} (${(byteCount / 1048576).toFixed(2)} MB)`);
          await drive.uploadFileFromPath(leafName, tmpFile, byteCount, parentId, existing?.id || null);
          res.writeHead(existing ? 204 : 201);
          res.end();
        } finally {
          await fs.promises.unlink(tmpFile).catch(() => undefined);
        }
        return;
      }

      // ---- MKCOL ----
      if (method === 'MKCOL') {
        if (segments.length === 0) {
          res.writeHead(405);
          res.end();
          return;
        }
        if (isEphemeral) {
          res.writeHead(201);
          res.end();
          return;
        }
        const parentResolved = drive.resolvePath(segments.slice(0, -1));
        if (!parentResolved.isRoot && (!parentResolved.item || parentResolved.item.type !== 'folder')) {
          res.writeHead(409);
          res.end();
          return;
        }
        if (parentResolved.item?.readOnly) {
          res.writeHead(403);
          res.end();
          return;
        }
        await drive.createFolder(leafName, parentResolved.isRoot ? null : parentResolved.item.id);
        res.writeHead(201);
        res.end();
        return;
      }

      // ---- MOVE / COPY ----
      if (method === 'MOVE' || method === 'COPY') {
        const destHeader = req.headers.destination;
        if (typeof destHeader !== 'string' || !destHeader) {
          res.writeHead(400);
          res.end();
          return;
        }
        const destUrl = new URL(destHeader, 'http://127.0.0.1');
        const destSegs = decodeDavSegments(destUrl.pathname);
        if (destSegs.length === 0) {
          res.writeHead(403);
          res.end();
          return;
        }
        const destKey = destSegs.join('/');
        const destName = destSegs[destSegs.length - 1];

        if (isEphemeral || isMacEphemeralName(destName)) {
          const eph = drive.ephemeralFiles.get(key);
          if (eph) {
            drive.ephemeralFiles.set(destKey, { ...eph, updatedAt: new Date().toISOString() });
            if (method === 'MOVE') drive.ephemeralFiles.delete(key);
          }
          res.writeHead(201);
          res.end();
          return;
        }

        const sourceResolved = drive.resolvePath(segments);
        if (!sourceResolved.item) {
          res.writeHead(404);
          res.end();
          return;
        }

        const destParent = drive.resolvePath(destSegs.slice(0, -1));
        if (!destParent.isRoot && (!destParent.item || destParent.item.type !== 'folder')) {
          res.writeHead(409);
          res.end();
          return;
        }
        if (destParent.item?.readOnly) {
          res.writeHead(403);
          res.end();
          return;
        }

        const targetParentId = destParent.isRoot ? null : destParent.item.id;
        if (method === 'MOVE') {
          await drive.moveOrRename(sourceResolved.item.id, targetParentId, destName);
        } else {
          await drive.copyItem(sourceResolved.item.id, targetParentId, destName);
        }
        res.writeHead(201);
        res.end();
        return;
      }

      // ---- DELETE ----
      if (method === 'DELETE') {
        if (isEphemeral) {
          drive.ephemeralFiles.delete(key);
          res.writeHead(204);
          res.end();
          return;
        }
        if (drive.stagedPuts.has(key)) {
          drive.stagedPuts.delete(key);
          res.writeHead(204);
          res.end();
          return;
        }
        const resolved = drive.resolvePath(segments);
        if (!resolved.item) {
          res.writeHead(404);
          res.end();
          return;
        }
        await drive.deleteItem(resolved.item.id);
        res.writeHead(204);
        res.end();
        return;
      }

      // ---- LOCK / UNLOCK / PROPPATCH ----
      if (method === 'LOCK') {
        const lockToken = `opaquelocktoken:${crypto.randomUUID()}`;
        const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:prop xmlns:D="DAV:">
  <D:lockdiscovery>
    <D:activelock>
      <D:locktype><D:write/></D:locktype>
      <D:lockscope><D:exclusive/></D:lockscope>
      <D:depth>0</D:depth>
      <D:timeout>Second-600</D:timeout>
      <D:locktoken><D:href>${lockToken}</D:href></D:locktoken>
    </D:activelock>
  </D:lockdiscovery>
</D:prop>`;
        res.writeHead(200, {
          'Content-Type': 'application/xml; charset=utf-8',
          'Lock-Token': `<${lockToken}>`,
        });
        res.end(xml);
        return;
      }

      if (method === 'UNLOCK') {
        // If Finder created a truly empty file (0-byte PUT -> LOCK -> UNLOCK without data PUT), commit it now
        const staged = drive.stagedPuts.get(key);
        if (staged) {
          drive.stagedPuts.delete(key);
          ensureDir(TEMP_DIR, 0o700);
          const emptyFile = path.join(TEMP_DIR, `empty_${Date.now()}.bin`);
          fs.writeFileSync(emptyFile, Buffer.alloc(0));
          try {
            await drive.uploadFileFromPath(staged.name, emptyFile, 0, staged.parentId, null);
          } finally {
            await fs.promises.unlink(emptyFile).catch(() => undefined);
          }
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'PROPPATCH') {
        const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${xmlEscape(
          encodeDavPath(segments, false)
        )}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      res.writeHead(405);
      res.end();
    } catch (err) {
      console.error('WebDAV error:', err?.message || err);
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('Internal WebDAV Error');
      }
    }
  });
}

// ---------------- macOS Mount Lifecycle ----------------

function isMountedAt(mountPoint) {
  try {
    const output = execFileSync('mount', [], { encoding: 'utf8' });
    return output.includes(` on ${mountPoint} `);
  } catch {
    return false;
  }
}

function unmountSafely(mountPoint) {
  if (!isMountedAt(mountPoint)) return;
  try {
    execFileSync('umount', [mountPoint], { stdio: 'ignore' });
  } catch {
    try {
      execFileSync('diskutil', ['unmount', 'force', mountPoint], { stdio: 'ignore' });
    } catch {
      // Ignore if already detached
    }
  }
}

function mountOnMacOS(mountPoint, authUrl) {
  unmountSafely(mountPoint);
  fs.mkdirSync(mountPoint, { recursive: true });

  return new Promise((resolve, reject) => {
    execFile('mount_webdav', ['-v', 'TeleMount', authUrl, mountPoint], (err, _stdout, stderr) => {
      if (err) {
        reject(new Error(stderr?.trim() || err.message));
        return;
      }
      resolve();
    });
  });
}

async function listenOnAvailablePort(server, preferredPort) {
  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : preferredPort);
        });
      } else {
        reject(err);
      }
    });
    server.listen(preferredPort, '127.0.0.1', () => {
      resolve(preferredPort);
    });
  });
}

async function main() {
  console.log('======================================================');
  console.log('  TeleMount — Native macOS Telegram Drive');
  console.log('======================================================');

  const { apiId, apiHash } = await loadApiCredentials();
  const client = await authenticateTelegram(apiId, apiHash);

  console.log('Indexing Telegram Drive, Saved Messages, and Private Channels...');
  const drive = new LocalTelegramDrive(client);
  await drive.initialize();
  console.log(`Indexed ${drive.getActiveItems().length} items from Telegram.`);

  const authUser = 'telemount';
  const authPass = crypto.randomBytes(16).toString('hex');
  const server = createLocalWebDavServer(drive, authUser, authPass);
  const port = await listenOnAvailablePort(server, DEFAULT_PORT);
  const authUrl = `http://${authUser}:${authPass}@127.0.0.1:${port}/webdav`;

  console.log(`Local WebDAV bridge listening on http://127.0.0.1:${port}/webdav`);

  // Background refresh so changes from the web app appear in Finder automatically
  const syncInterval = setInterval(() => {
    drive.syncFromTelegram().catch(() => undefined);
  }, 45_000);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\nUnmounting TeleMount and disconnecting cleanly...');
    clearInterval(syncInterval);
    if (process.platform === 'darwin') {
      unmountSafely(MOUNT_POINT);
    }
    server.close();
    await client.destroy().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (process.platform === 'darwin') {
    console.log(`Mounting Telegram Drive at ${MOUNT_POINT}...`);
    await mountOnMacOS(MOUNT_POINT, authUrl);
    console.log(`\nMounted successfully at ${MOUNT_POINT}!`);
    console.log('Files >1.9 GiB are automatically split into Telegram parts and streamed seamlessly.');
    console.log('Keep this window open while using the drive. Press Ctrl+C to unmount safely.\n');
    execFile('open', [MOUNT_POINT], () => undefined);
  } else {
    console.log(`\nWebDAV drive ready at http://127.0.0.1:${port}/webdav`);
    console.log(`Username: ${authUser} | Password: ${authPass}`);
    console.log('Press Ctrl+C to stop.\n');
  }
}

main().catch((err) => {
  console.error('\nTeleMount failed to start:', err?.message || err);
  process.exit(1);
});
