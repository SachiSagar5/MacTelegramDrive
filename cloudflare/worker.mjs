import { Container, getContainer } from '@cloudflare/containers';

export class TeleMountContainer extends Container {
  defaultPort = 3000;
  // Keep MTProto Telegram session & active WebDAV mount warm between requests
  sleepAfter = '30m';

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
    // Route all requests (UI, /api/*, and /webdav/*) to the single stateful TeleMount container
    const container = getContainer(env.TELEMOUNT_CONTAINER, 'telemount-primary');
    return container.fetch(request);
  },
};
