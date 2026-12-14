import { Container, getContainer } from '@cloudflare/containers';

export class TeleMountContainer extends Container {
  defaultPort = 3000;
  // Keep MTProto Telegram session & active WebDAV mount warm between requests
  sleepAfter = '30m';
  enableInternet = true;

  constructor(ctx, env) {
    super(ctx, env);
    this.envVars = {
      NODE_ENV: env.NODE_ENV || 'production',
      PORT: '3000',
      APP_URL: env.APP_URL || '',
      TELEGRAM_API_ID: env.TELEGRAM_API_ID || '',
      TELEGRAM_API_HASH: env.TELEGRAM_API_HASH || '',
    };
  }
}

export default {
  async fetch(request, env) {
    // Preserve public Worker hostname & protocol for WebDAV mount URLs and Secure cookies
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    if (!headers.has('x-forwarded-host')) {
      headers.set('x-forwarded-host', url.host);
    }
    if (!headers.has('x-forwarded-proto')) {
      headers.set('x-forwarded-proto', url.protocol.replace(':', ''));
    }
    const forwardedRequest = new Request(request, { headers });

    // Route all requests (UI, /api/*, and /webdav/*) to the single stateful TeleMount container
    const container = getContainer(env.TELEMOUNT_CONTAINER, 'telemount-primary');
    return container.fetch(forwardedRequest);
  },
};
