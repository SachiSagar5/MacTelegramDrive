import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

export const APP_VERSION = '2.2.0';

export interface BuildMeta {
  version: string;
  buildId: string;
  builtAt: string;
  updateServerUrl?: string;
}

// ---- Minimal zero-dependency PNG + Apple ICNS generator for TeleMount.app ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function generateTeleMountIconPng(size = 128): Buffer {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const half = size / 2;
  const radius = size * 0.44;
  const corner = size * 0.19;

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < size; x++) {
      const dx = Math.abs(x + 0.5 - half);
      const dy = Math.abs(y + 0.5 - half);
      const qx = Math.max(dx - (radius - corner), 0);
      const qy = Math.max(dy - (radius - corner), 0);
      const dist = Math.hypot(qx, qy) - corner;

      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;

      if (dist <= 0.5) {
        const edgeAlpha = dist < -0.5 ? 1 : Math.max(0, Math.min(1, 0.5 - dist));
        const t = y / size;
        r = Math.round(28 * (1 - t) + 0 * t);
        g = Math.round(160 * (1 - t) + 102 * t);
        b = Math.round(248 * (1 - t) + 214 * t);
        a = Math.round(edgeAlpha * 255);

        const nx = (x + 0.5) / size;
        const ny = (y + 0.5) / size;
        const inDriveBase = nx >= 0.25 && nx <= 0.75 && ny >= 0.52 && ny <= 0.72;
        const inDriveTop =
          ny >= 0.31 && ny < 0.52 && nx >= 0.25 + (0.52 - ny) * 0.28 && nx <= 0.75 - (0.52 - ny) * 0.28;
        const inLed = Math.hypot(nx - 0.66, ny - 0.62) <= 0.032;
        const inSlot = nx >= 0.32 && nx <= 0.54 && ny >= 0.605 && ny <= 0.635;

        if ((inDriveBase || inDriveTop) && !inLed && !inSlot) {
          r = 255;
          g = 255;
          b = 255;
        } else if (inLed) {
          r = 0;
          g = 122;
          b = 255;
        } else if (inSlot) {
          r = 20;
          g = 126;
          b = 225;
        }
      }

      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', idat),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export function generateTeleMountIcns(): Buffer {
  const png = generateTeleMountIconPng(128);
  const iconHeader = Buffer.alloc(8);
  iconHeader.write('ic07', 0, 'ascii');
  iconHeader.writeUInt32BE(8 + png.length, 4);

  const totalLen = 8 + iconHeader.length + png.length;
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 'ascii');
  fileHeader.writeUInt32BE(totalLen, 4);

  return Buffer.concat([fileHeader, iconHeader, png]);
}

// ---- TeleMount.app Bundle Contents (Full UI + Express/Telegram/WebDAV Desktop App) ----

export function buildInfoPlist(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>TeleMount</string>
  <key>CFBundleExecutable</key>
  <string>TeleMount</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>com.telemount.drive</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>TeleMount</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${APP_VERSION}</string>
  <key>CFBundleVersion</key>
  <string>220</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
`;
}

export function buildDesktopRuntimePackageJson(): string {
  return JSON.stringify(
    {
      name: 'telemount-desktop-runtime',
      private: true,
      version: APP_VERSION,
      type: 'module',
      dependencies: {
        dotenv: '^17.2.3',
        express: '^4.21.2',
        multer: '^2.5.0',
        qrcode: '^1.5.4',
        telegram: '^2.26.22',
        tsx: '^4.21.0',
      },
    },
    null,
    2
  );
}

function hashDirectoryInto(dir: string, relPrefix: string, hash: crypto.Hash, latestMtime: { value: number }): void {
  if (!fs.existsSync(dir)) return;
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const ent of entries) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
    const abs = path.join(dir, ent.name);
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      hashDirectoryInto(abs, rel, hash, latestMtime);
    } else if (ent.isFile()) {
      try {
        const stat = fs.statSync(abs);
        if (stat.mtimeMs > latestMtime.value) latestMtime.value = stat.mtimeMs;
        hash.update(rel);
        hash.update('\0');
        hash.update(fs.readFileSync(abs));
        hash.update('\0');
      } catch {
        // Ignore transient file read errors during dev rebuilds
      }
    }
  }
}

export function computeBuildInfo(rootDir: string, updateServerUrl?: string): BuildMeta {
  const hash = crypto.createHash('sha256');
  const latestMtime = { value: 0 };

  hash.update(APP_VERSION);
  hash.update('\0');
  hash.update(buildDesktopRuntimePackageJson());
  hash.update('\0');

  for (const relFile of ['server.ts', 'tsconfig.json']) {
    const abs = path.resolve(rootDir, relFile);
    if (fs.existsSync(abs)) {
      try {
        const stat = fs.statSync(abs);
        if (stat.mtimeMs > latestMtime.value) latestMtime.value = stat.mtimeMs;
        hash.update(relFile);
        hash.update('\0');
        hash.update(fs.readFileSync(abs));
        hash.update('\0');
      } catch {
        // Ignore
      }
    }
  }

  // Always include server, scripts, and compiled dist (plus src/ in dev mode so any live edit triggers update notice)
  const dirsToHash =
    process.env.NODE_ENV !== 'production'
      ? ['server', 'scripts', 'src', 'dist']
      : ['dist', 'server', 'scripts', 'src/types'];

  for (const sub of dirsToHash) {
    hashDirectoryInto(path.resolve(rootDir, sub), sub, hash, latestMtime);
  }

  const buildId = hash.digest('hex').slice(0, 12);
  const builtAt = latestMtime.value > 0 ? new Date(latestMtime.value).toISOString() : new Date().toISOString();

  return {
    version: APP_VERSION,
    buildId,
    builtAt,
    ...(updateServerUrl ? { updateServerUrl } : {}),
  };
}

export function readInstalledBuildMeta(rootDir: string): BuildMeta {
  try {
    const metaPath = path.resolve(rootDir, 'build-meta.json');
    if (fs.existsSync(metaPath)) {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<BuildMeta>;
      if (parsed && typeof parsed.buildId === 'string' && parsed.buildId.length > 0) {
        return {
          version: typeof parsed.version === 'string' ? parsed.version : APP_VERSION,
          buildId: parsed.buildId,
          builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : new Date().toISOString(),
          updateServerUrl: typeof parsed.updateServerUrl === 'string' ? parsed.updateServerUrl : undefined,
        };
      }
    }
  } catch {
    // Fall back to computed build info
  }
  return computeBuildInfo(rootDir);
}

/**
 * Native macOS launcher inside TeleMount.app/Contents/MacOS/TeleMount.
 * Starts the full bundled TeleMount Express + React UI + WebDAV server on 127.0.0.1:4190
 * and opens the exact same TeleMount UI (including Login with QR & Phone) inside a
 * dedicated standalone macOS app window — zero Terminal prompts needed.
 */
export function buildAppLauncherScript(): string {
  return `#!/bin/bash
set -e

NVM_LATEST="$(ls "$HOME/.nvm/versions/node" 2>/dev/null | tail -n 1 || true)"
NVM_BIN=""
if [ -n "$NVM_LATEST" ]; then
  NVM_BIN="$HOME/.nvm/versions/node/$NVM_LATEST/bin:"
fi
export PATH="/opt/homebrew/bin:/usr/local/bin:\${NVM_BIN}$HOME/.volta/bin:$HOME/.fnm/current/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

CONTENTS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
BUNDLED_APP="$CONTENTS_DIR/Resources/app"
DATA_DIR="$HOME/.telemount-mac"
WORK_APP="$DATA_DIR/app"
RUNTIME_DIR="$DATA_DIR/runtime"
CONFIG_ENV="$DATA_DIR/credentials.env"
LOG_FILE="$DATA_DIR/server.log"
PID_FILE="$DATA_DIR/server.pid"
PORT="\${TELEMOUNT_PORT:-4190}"
APP_URL="http://127.0.0.1:\${PORT}"

mkdir -p "$DATA_DIR" "$WORK_APP" "$RUNTIME_DIR"
chmod 700 "$DATA_DIR"

show_alert() {
  osascript -e "display alert \\"TeleMount\\" message \\"$1\\" as critical" >/dev/null 2>&1 || true
}

notify_mac() {
  osascript -e "display notification \\"$1\\" with title \\"TeleMount\\"" >/dev/null 2>&1 || true
}

open_desktop_window() {
  local profile_dir="$DATA_DIR/window-profile"
  mkdir -p "$profile_dir"

  # Prefer dedicated standalone Chromium app-window mode (no browser tabs or URL bar)
  local browsers=(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"
    "/Applications/Arc.app/Contents/MacOS/Arc"
    "/Applications/Chromium.app/Contents/MacOS/Chromium"
  )

  for bin in "\${browsers[@]}"; do
    if [ -x "$bin" ]; then
      "$bin" \\
        --app="$APP_URL" \\
        --user-data-dir="$profile_dir" \\
        --window-size=1280,840 \\
        --new-window </dev/null >/dev/null 2>&1 &
      return 0
    fi
  done

  # Fallback to default macOS browser (Safari)
  open "$APP_URL"
}

# Decide whether the bundled app inside TeleMount.app is newer than ~/.telemount-mac/app
SHOULD_SYNC_BUNDLE=1
if [ -f "$WORK_APP/server.ts" ] && [ -f "$WORK_APP/dist/index.html" ] && [ -f "$WORK_APP/build-meta.json" ] && [ -f "$BUNDLED_APP/build-meta.json" ]; then
  SYNC_DECISION=$(node -e '
    const fs = require("fs");
    try {
      const work = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const bundled = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
      const workTs = Date.parse(work.builtAt || "") || 0;
      const bundledTs = Date.parse(bundled.builtAt || "") || 0;
      console.log(bundledTs > workTs ? "sync" : "keep");
    } catch {
      console.log("sync");
    }
  ' "$WORK_APP/build-meta.json" "$BUNDLED_APP/build-meta.json" 2>/dev/null || echo "sync")
  if [ "$SYNC_DECISION" = "keep" ]; then
    SHOULD_SYNC_BUNDLE=0
  fi
fi

# If TeleMount server is already running cleanly AND no newer bundle needs syncing, just focus/open the window
if [ "$SHOULD_SYNC_BUNDLE" -eq 0 ] && curl -sf -m 2 "$APP_URL/api/health" >/dev/null 2>&1; then
  open_desktop_window
  exit 0
fi

# If an older TeleMount instance is running on the same port while installing a newer .app, stop it cleanly first
if curl -sf -m 2 "$APP_URL/api/health" >/dev/null 2>&1; then
  if [ -f "$PID_FILE" ]; then
    OLD_PID=$(cat "$PID_FILE" 2>/dev/null || true)
    [ -n "$OLD_PID" ] && kill -TERM "$OLD_PID" 2>/dev/null || true
  fi
  lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | xargs kill -TERM 2>/dev/null || true
  sleep 0.6
fi

# 1. Verify Node.js 18+
if ! command -v node >/dev/null 2>&1; then
  BTN=$(osascript -e 'button returned of (display alert "Node.js Required" message "TeleMount needs Node.js 18+ to run locally on your Mac. Install it via Homebrew (brew install node) or download from nodejs.org." buttons {"Cancel", "Open nodejs.org"} default button "Open nodejs.org")' 2>/dev/null || echo "Cancel")
  if [ "$BTN" = "Open nodejs.org" ]; then
    open "https://nodejs.org"
  fi
  exit 1
fi

# 2. First-run one-time Telegram API credentials via native macOS dialogs (stored locally with 0600 permissions)
if [ ! -f "$CONFIG_ENV" ] && [ -f "$DATA_DIR/config.json" ]; then
  LEGACY_ID=$(node -e "const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(String(c.apiId||'').trim())" "$DATA_DIR/config.json" 2>/dev/null || true)
  LEGACY_HASH=$(node -e "const c=JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')); console.log(String(c.apiHash||'').trim())" "$DATA_DIR/config.json" 2>/dev/null || true)
  if [ -n "$LEGACY_ID" ] && [ -n "$LEGACY_HASH" ]; then
    umask 077
    printf 'TELEGRAM_API_ID=%s\\nTELEGRAM_API_HASH=%s\\n' "$LEGACY_ID" "$LEGACY_HASH" > "$CONFIG_ENV"
    chmod 600 "$CONFIG_ENV"
  fi
fi

if [ ! -f "$CONFIG_ENV" ]; then
  API_ID=$(osascript -e 'text returned of (display dialog "First-time setup (1/2): Enter your numeric Telegram API ID from https://my.telegram.org/apps\\n\\nStored privately on your Mac in ~/.telemount-mac/credentials.env" default answer "" with title "TeleMount Setup")' 2>/dev/null | tr -d '[:space:]' || true)
  if [ -z "$API_ID" ]; then
    exit 0
  fi
  API_HASH=$(osascript -e 'text returned of (display dialog "First-time setup (2/2): Enter your Telegram API Hash from https://my.telegram.org/apps" default answer "" with title "TeleMount Setup")' 2>/dev/null | tr -d '[:space:]' || true)
  if [ -z "$API_HASH" ]; then
    exit 0
  fi
  umask 077
  printf 'TELEGRAM_API_ID=%s\\nTELEGRAM_API_HASH=%s\\n' "$API_ID" "$API_HASH" > "$CONFIG_ENV"
  chmod 600 "$CONFIG_ENV"
fi

# 3. Sync bundled UI + server code into ~/.telemount-mac/app when needed
if [ "$SHOULD_SYNC_BUNDLE" -eq 1 ]; then
  rm -rf "$WORK_APP/dist" "$WORK_APP/server" "$WORK_APP/scripts" "$WORK_APP/src"
  cp -R "$BUNDLED_APP/." "$WORK_APP/"
fi

# 4. Install lean server runtime dependencies once (~5s first run only)
if [ ! -x "$RUNTIME_DIR/node_modules/.bin/tsx" ] || [ ! -d "$RUNTIME_DIR/node_modules/telegram" ] || [ ! -d "$RUNTIME_DIR/node_modules/express" ]; then
  notify_mac "Setting up TeleMount runtime (first launch only)..."
  cp "$WORK_APP/package.json" "$RUNTIME_DIR/package.json"
  if ! npm --prefix "$RUNTIME_DIR" install --no-audit --no-fund --legacy-peer-deps >>"$LOG_FILE" 2>&1; then
    show_alert "Failed to install TeleMount runtime dependencies. Check ~/.telemount-mac/server.log for details."
    exit 1
  fi
fi

ln -sfn "$RUNTIME_DIR/node_modules" "$WORK_APP/node_modules"

# Clean up any leftover listener on the local port
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$OLD_PID" ]; then
    kill "$OLD_PID" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
fi
lsof -tiTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | xargs kill 2>/dev/null || true

# 5. Spawn readiness helper that opens the standalone TeleMount UI window the moment localhost responds
(
  for _ in $(seq 1 120); do
    if curl -sf -m 2 "$APP_URL/api/health" >/dev/null 2>&1; then
      open_desktop_window
      exit 0
    fi
    sleep 0.25
  done
  show_alert "TeleMount local server did not respond on $APP_URL. Check ~/.telemount-mac/server.log for details."
) </dev/null >/dev/null 2>&1 &

# 6. Run the local TeleMount server in a supervised in-place update loop.
#    Exit code 42 means an in-place update was installed into ~/.telemount-mac/app
#    and the launcher should immediately restart the updated server without uninstalling!
set -a
# shellcheck disable=SC1090
source "$CONFIG_ENV"
set +a

export NODE_ENV=production
export PORT="$PORT"
export APP_URL="$APP_URL"
export TELEMOUNT_DESKTOP_MODE=1
export TELEMOUNT_DATA_DIR="$DATA_DIR"
export TELEMOUNT_APP_BUNDLE_DIR="$BUNDLED_APP"

CHILD_PID=""
cleanup_child() {
  if [ -n "$CHILD_PID" ]; then
    kill -TERM "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  rm -f "$PID_FILE"
  exit 0
}
trap cleanup_child INT TERM

cd "$WORK_APP"
while true; do
  ln -sfn "$RUNTIME_DIR/node_modules" "$WORK_APP/node_modules"
  "$RUNTIME_DIR/node_modules/.bin/tsx" "$WORK_APP/server.ts" >>"$LOG_FILE" 2>&1 &
  CHILD_PID=$!
  echo "$CHILD_PID" > "$PID_FILE"
  set +e
  wait "$CHILD_PID"
  EXIT_CODE=$?
  set -e
  CHILD_PID=""
  if [ "$EXIT_CODE" -eq 42 ]; then
    notify_mac "TeleMount updated! Restarting..."
    sleep 0.3
    continue
  fi
  rm -f "$PID_FILE"
  exit "$EXIT_CODE"
done
`;
}

export function buildZipHelperCommand(): string {
  return `#!/bin/bash
set -e
DIR="$(cd "$(dirname "$0")" && pwd)"
APP="$DIR/TeleMount.app"

if [ -d "$APP" ]; then
  # Clear browser quarantine and apply local ad-hoc signature so macOS launches TeleMount.app cleanly
  xattr -cr "$APP" 2>/dev/null || true
  chmod +x "$APP/Contents/MacOS/TeleMount" 2>/dev/null || true
  codesign --force --deep --sign - "$APP" 2>/dev/null || true
  open "$APP"
else
  echo "TeleMount.app not found next to this script."
  exit 1
fi
`;
}

export function buildReadmeText(): string {
  return `TeleMount — Native macOS Telegram Drive App
===========================================

How to install and launch TeleMount on macOS:
1. Drag TeleMount.app into your Applications folder (or open TeleMount.app directly).
   - If downloaded via TeleMount-macOS.zip, double-click Open-TeleMount.command once to
     clear macOS browser quarantine and open TeleMount.app immediately.
2. On first launch, enter your Telegram API ID & API Hash in the macOS setup prompt
   (from https://my.telegram.org/apps — stored privately on your Mac in ~/.telemount-mac).
3. The full TeleMount desktop window opens with the exact same Login screen (Telegram QR
   Code or Phone Number) and Finder-style drive UI.
4. As soon as you sign in, TeleMount automatically mounts ~/TeleMount natively in macOS
   Finder (supporting >1.9 GB multi-part files, Saved Messages, and Private Channels).

Requirements: macOS 12+ and Node.js 18+ (brew install node).
`;
}

// ---- Pure-Node ZIP archive generator with UNIX 0755 permissions for macOS Archive Utility ----

interface ZipEntry {
  name: string;
  data: Buffer;
  mode: number;
  isDir?: boolean;
}

function createUnixZipBuffer(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(now.getFullYear(), 1980) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const uncompressed = entry.isDir ? Buffer.alloc(0) : entry.data;
    const compressed = entry.isDir ? Buffer.alloc(0) : zlib.deflateRawSync(uncompressed, { level: 6 });
    const method = entry.isDir ? 0 : 8;
    const checksum = entry.isDir ? 0 : crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const unixFileType = entry.isDir ? 0o040000 : 0o100000;
    const externalAttr = (((unixFileType | (entry.mode & 0o777)) << 16) | (entry.isDir ? 0x10 : 0)) >>> 0;

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function collectDirectoryFiles(baseDir: string, relPrefix: string, out: ZipEntry[]): void {
  if (!fs.existsSync(baseDir)) return;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const ent of entries) {
    const abs = path.join(baseDir, ent.name);
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      out.push({ name: `${rel}/`, data: Buffer.alloc(0), mode: 0o755, isDir: true });
      collectDirectoryFiles(abs, rel, out);
    } else if (ent.isFile()) {
      out.push({ name: rel, data: fs.readFileSync(abs), mode: 0o644 });
    }
  }
}

export function collectDesktopAppPayloadEntries(
  rootDir: string,
  prefix = '',
  updateServerUrl?: string
): ZipEntry[] {
  const p = (rel: string) => (prefix ? `${prefix}/${rel}` : rel);
  const entries: ZipEntry[] = [];

  if (prefix) {
    entries.push({ name: `${prefix}/`, data: Buffer.alloc(0), mode: 0o755, isDir: true });
  }

  // Lean runtime package.json (only server runtime deps — no devDependencies)
  entries.push({
    name: p('package.json'),
    data: Buffer.from(buildDesktopRuntimePackageJson(), 'utf8'),
    mode: 0o644,
  });

  // Deterministic build metadata so the Mac app knows its exact buildId and update server URL
  const buildMeta = computeBuildInfo(rootDir, updateServerUrl);
  entries.push({
    name: p('build-meta.json'),
    data: Buffer.from(JSON.stringify(buildMeta, null, 2), 'utf8'),
    mode: 0o644,
  });

  // Top-level server files
  for (const relFile of ['server.ts', 'tsconfig.json']) {
    const abs = path.resolve(rootDir, relFile);
    if (fs.existsSync(abs)) {
      entries.push({ name: p(relFile), data: fs.readFileSync(abs), mode: 0o644 });
    }
  }

  // Directories needed by server.ts + compiled React frontend (dist/)
  const subDirs = ['dist', 'server', 'scripts', 'src/types'];
  for (const sub of subDirs) {
    const absSub = path.resolve(rootDir, sub);
    if (!fs.existsSync(absSub)) continue;

    // Ensure intermediate parent directories exist (e.g. src/ before src/types/)
    const parts = sub.split('/');
    let accum = '';
    for (const seg of parts) {
      accum = accum ? `${accum}/${seg}` : seg;
      const dirName = `${p(accum)}/`;
      if (!entries.some((e) => e.name === dirName)) {
        entries.push({ name: dirName, data: Buffer.alloc(0), mode: 0o755, isDir: true });
      }
    }
    collectDirectoryFiles(absSub, p(sub), entries);
  }

  return entries;
}

export function buildMacUpdateBundleZipBuffer(rootDir: string, updateServerUrl?: string): Buffer {
  return createUnixZipBuffer(collectDesktopAppPayloadEntries(rootDir, '', updateServerUrl));
}

export function buildMacAppZipBuffer(rootDir: string, updateServerUrl?: string): Buffer {
  const icns = generateTeleMountIcns();
  const appPayload = collectDesktopAppPayloadEntries(
    rootDir,
    'TeleMount-macOS/TeleMount.app/Contents/Resources/app',
    updateServerUrl
  );

  // IMPORTANT: Package under TeleMount-macOS/ inside TeleMount-macOS.zip (never *.app.zip)
  const entries: ZipEntry[] = [
    { name: 'TeleMount-macOS/', data: Buffer.alloc(0), mode: 0o755, isDir: true },
    { name: 'TeleMount-macOS/TeleMount.app/', data: Buffer.alloc(0), mode: 0o755, isDir: true },
    { name: 'TeleMount-macOS/TeleMount.app/Contents/', data: Buffer.alloc(0), mode: 0o755, isDir: true },
    { name: 'TeleMount-macOS/TeleMount.app/Contents/MacOS/', data: Buffer.alloc(0), mode: 0o755, isDir: true },
    { name: 'TeleMount-macOS/TeleMount.app/Contents/Resources/', data: Buffer.alloc(0), mode: 0o755, isDir: true },
    {
      name: 'TeleMount-macOS/TeleMount.app/Contents/Info.plist',
      data: Buffer.from(buildInfoPlist(), 'utf8'),
      mode: 0o644,
    },
    {
      name: 'TeleMount-macOS/TeleMount.app/Contents/PkgInfo',
      data: Buffer.from('APPL????', 'ascii'),
      mode: 0o644,
    },
    {
      name: 'TeleMount-macOS/TeleMount.app/Contents/MacOS/TeleMount',
      data: Buffer.from(buildAppLauncherScript(), 'utf8'),
      mode: 0o755,
    },
    {
      name: 'TeleMount-macOS/TeleMount.app/Contents/Resources/AppIcon.icns',
      data: icns,
      mode: 0o644,
    },
    ...appPayload,
    {
      name: 'TeleMount-macOS/Open-TeleMount.command',
      data: Buffer.from(buildZipHelperCommand(), 'utf8'),
      mode: 0o755,
    },
    {
      name: 'TeleMount-macOS/README.txt',
      data: Buffer.from(buildReadmeText(), 'utf8'),
      mode: 0o644,
    },
  ];

  return createUnixZipBuffer(entries);
}

/**
 * Generates a self-contained macOS .command script that uses Apple's native `hdiutil`
 * on the user's Mac to create a genuine compressed HFS+ UDZO `TeleMount-macOS.dmg`
 * on ~/Desktop containing the complete ad-hoc signed `TeleMount.app` (exact same UI
 * + Login screen + local Telegram/WebDAV backend), mounts the DMG, and opens
 * `TeleMount.app` immediately in a native macOS app window.
 */
export function buildMacDmgGeneratorCommand(rootDir: string, updateServerUrl?: string): string {
  const payloadZipB64 = createUnixZipBuffer(
    collectDesktopAppPayloadEntries(rootDir, '', updateServerUrl)
  ).toString('base64');
  const plistB64 = Buffer.from(buildInfoPlist(), 'utf8').toString('base64');
  const launcherB64 = Buffer.from(buildAppLauncherScript(), 'utf8').toString('base64');
  const icnsB64 = generateTeleMountIcns().toString('base64');
  const readmeB64 = Buffer.from(buildReadmeText(), 'utf8').toString('base64');

  return `#!/bin/bash
set -e

echo "======================================================="
echo "  TeleMount — Native macOS .dmg Builder & Desktop App"
echo "======================================================="

if [ "$(uname -s)" != "Darwin" ]; then
  echo "ERROR: Apple hdiutil requires macOS to create a native .dmg disk image."
  exit 1
fi

STAGE_DIR="$(mktemp -d /tmp/telemount-dmg.XXXXXX)"
APP_BUNDLE="$STAGE_DIR/TeleMount.app"
DMG_OUT="$HOME/Desktop/TeleMount-macOS.dmg"

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

echo "1/4 Packaging full TeleMount UI + server inside TeleMount.app..."
mkdir -p "$APP_BUNDLE/Contents/MacOS" "$APP_BUNDLE/Contents/Resources/app"

cat << 'EOF_PLIST' | (base64 -D 2>/dev/null || base64 -d) > "$APP_BUNDLE/Contents/Info.plist"
${plistB64}
EOF_PLIST

printf 'APPL????' > "$APP_BUNDLE/Contents/PkgInfo"

cat << 'EOF_BIN' | (base64 -D 2>/dev/null || base64 -d) > "$APP_BUNDLE/Contents/MacOS/TeleMount"
${launcherB64}
EOF_BIN
chmod 755 "$APP_BUNDLE/Contents/MacOS/TeleMount"

cat << 'EOF_ICNS' | (base64 -D 2>/dev/null || base64 -d) > "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
${icnsB64}
EOF_ICNS

cat << 'EOF_PAYLOAD_ZIP' | (base64 -D 2>/dev/null || base64 -d) > "$STAGE_DIR/app-payload.zip"
${payloadZipB64}
EOF_PAYLOAD_ZIP
unzip -q "$STAGE_DIR/app-payload.zip" -d "$APP_BUNDLE/Contents/Resources/app"
rm -f "$STAGE_DIR/app-payload.zip"

cat << 'EOF_README' | (base64 -D 2>/dev/null || base64 -d) > "$STAGE_DIR/README.txt"
${readmeB64}
EOF_README

xattr -cr "$APP_BUNDLE" 2>/dev/null || true
codesign --force --deep --sign - "$APP_BUNDLE" 2>/dev/null || true

ln -s /Applications "$STAGE_DIR/Applications"

echo "2/4 Creating genuine Apple UDZO disk image at $DMG_OUT..."
rm -f "$DMG_OUT"
hdiutil create -volname "TeleMount" -srcfolder "$STAGE_DIR" -ov -format UDZO "$DMG_OUT" >/dev/null
xattr -cr "$DMG_OUT" 2>/dev/null || true

echo "3/4 Mounting $DMG_OUT in Finder..."
hdiutil detach "/Volumes/TeleMount" 2>/dev/null || true
hdiutil attach "$DMG_OUT" >/dev/null
sleep 1
open "/Volumes/TeleMount"

echo "4/4 Launching TeleMount.app (full TeleMount UI + auto ~/TeleMount Finder mount)..."
open "/Volumes/TeleMount/TeleMount.app"

echo ""
echo "Done! Your TeleMount.app desktop window is opening now."
echo "Drag TeleMount.app to Applications anytime from $DMG_OUT."
`;
}
