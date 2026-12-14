# Deploying TeleMount on Cloudflare

TeleMount runs an Express server with live Telegram MTProto sessions, disk-backed resumable chunked uploads, and an RFC 4918 WebDAV server (`/webdav`). Two Cloudflare deployment paths are included.

## Option 1: Cloudflare Containers (`wrangler deploy`)

Cloudflare Containers runs the Node.js Express server inside a managed container behind a Cloudflare Worker with HTTPS, making native macOS Finder WebDAV (`⌘K` / `mount_webdav`) reachable from anywhere.

1. Install Wrangler and the Cloudflare Containers SDK locally:
   ```bash
   npm install -D wrangler
   npm install @cloudflare/containers
   ```
2. Update `vars.APP_URL` in `wrangler.jsonc` to your Workers URL or custom domain (for example, `https://drive.yourdomain.com`).
3. Authenticate with Cloudflare and set your Telegram secrets (never commit them to `wrangler.jsonc`):
   ```bash
   npx wrangler login
   npx wrangler secret put TELEGRAM_API_ID
   npx wrangler secret put TELEGRAM_API_HASH
   ```
4. Deploy (requires Docker running locally to build `./Dockerfile`):
   ```bash
   npx wrangler deploy
   ```

## Option 2: Self-Hosted Mac/VPS via Cloudflare Tunnel (`cloudflared`)

If you want to run TeleMount directly on your Mac or a Linux server with zero port forwarding and automatic HTTPS:

1. Start TeleMount locally with `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `APP_URL=https://drive.yourdomain.com` in `.env`:
   ```bash
   npm run build && npm run start
   ```
2. Create a tunnel and route DNS:
   ```bash
   brew install cloudflared
   cloudflared tunnel login
   cloudflared tunnel create telemount
   cloudflared tunnel route dns telemount drive.yourdomain.com
   ```
3. Copy `cloudflare/tunnel-config.example.yml` to `~/.cloudflared/config.yml`, fill in your tunnel UUID and hostname, and run:
   ```bash
   cloudflared tunnel run telemount
   ```
