import type { IncomingMessage, ServerResponse } from 'node:http';
import { webhookCallback } from 'grammy';

let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;

export default async function (req: IncomingMessage, res: ServerResponse) {
  try {
    if (!handler) {
      const { createBot } = await import('../src/bot.js');
      const bot = createBot();
      handler = webhookCallback(bot, 'http', {
        timeoutMilliseconds: 55_000,
        onTimeout: 'return',
      });
    }
    await handler(req, res);
  } catch (err) {
    console.error('[Webhook fatal error]', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      res.end(`Webhook error: ${msg}`);
    }
  }
}
