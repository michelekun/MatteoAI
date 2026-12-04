import { webhookCallback } from 'grammy';
import { createBot } from '../src/bot.js';

const bot = createBot();

export default webhookCallback(bot, 'http');
