import type { IncomingMessage, ServerResponse } from 'node:http';
import { webhookCallback } from 'grammy';
import { createBot } from '../src/bot.js';

let handler: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | null = null;

export default async function (req: IncomingMessage, res: ServerResponse) {
  try {
    if (!handler) {
      const bot = createBot();
      handler = webhookCallback(bot, 'http');
    }
    await handler(req, res);
  } catch (err) {
    console.error('[Webhook fatal error]', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end('Internal Server Error');
    }
  }
}
