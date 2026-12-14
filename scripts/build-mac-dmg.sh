#!/bin/bash
set -e

# Builds a genuine Apple UDZO TeleMount-macOS.dmg on macOS containing the complete
# TeleMount.app desktop app (exact same React UI + Login + Express/Telegram/WebDAV engine).
# Usage: npm run mac:dmg

if [ "$(uname -s)" != "Darwin" ]; then
  echo "ERROR: scripts/build-mac-dmg.sh must be run on macOS (requires Apple hdiutil)."
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
OUT_DIR="$ROOT_DIR/release"
STAGE_DIR="$(mktemp -d /tmp/telemount-dmg-stage.XXXXXX)"
DMG_PATH="$OUT_DIR/TeleMount-macOS.dmg"

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

# Always build a fresh production frontend dist/ before packaging the DMG
cd "$ROOT_DIR"
npm run build

mkdir -p "$OUT_DIR"

npx tsx -e "
import fs from 'fs';
import path from 'path';
import {
  buildInfoPlist,
  buildAppLauncherScript,
  buildDesktopRuntimePackageJson,
  buildReadmeText,
  generateTeleMountIcns,
} from './server/macPackager.ts';

const stage = process.argv[1];
const app = path.join(stage, 'TeleMount.app');
const resApp = path.join(app, 'Contents', 'Resources', 'app');

fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
fs.mkdirSync(resApp, { recursive: true });
fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), buildInfoPlist(), 'utf8');
fs.writeFileSync(path.join(app, 'Contents', 'PkgInfo'), 'APPL????', 'ascii');
fs.writeFileSync(path.join(app, 'Contents', 'MacOS', 'TeleMount'), buildAppLauncherScript(), { mode: 0o755 });
fs.writeFileSync(path.join(app, 'Contents', 'Resources', 'AppIcon.icns'), generateTeleMountIcns());
fs.writeFileSync(path.join(resApp, 'package.json'), buildDesktopRuntimePackageJson(), 'utf8');
fs.copyFileSync(path.resolve('./server.ts'), path.join(resApp, 'server.ts'));
fs.copyFileSync(path.resolve('./tsconfig.json'), path.join(resApp, 'tsconfig.json'));
fs.cpSync(path.resolve('./dist'), path.join(resApp, 'dist'), { recursive: true });
fs.cpSync(path.resolve('./server'), path.join(resApp, 'server'), { recursive: true });
fs.cpSync(path.resolve('./scripts'), path.join(resApp, 'scripts'), { recursive: true });
fs.mkdirSync(path.join(resApp, 'src'), { recursive: true });
fs.cpSync(path.resolve('./src/types'), path.join(resApp, 'src', 'types'), { recursive: true });
fs.writeFileSync(path.join(stage, 'README.txt'), buildReadmeText(), 'utf8');
" "$STAGE_DIR"

xattr -cr "$STAGE_DIR/TeleMount.app" 2>/dev/null || true
codesign --force --deep --sign - "$STAGE_DIR/TeleMount.app" 2>/dev/null || true

ln -s /Applications "$STAGE_DIR/Applications"

rm -f "$DMG_PATH"
hdiutil create -volname "TeleMount" -srcfolder "$STAGE_DIR" -ov -format UDZO "$DMG_PATH"

echo "Built macOS disk image with full UI: $DMG_PATH"
