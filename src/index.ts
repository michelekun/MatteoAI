import { createBot } from './bot.js';

const bot = createBot();

function shutdown(signal: string) {
  console.log(`\nRicevuto ${signal}, arresto del bot...`);
  bot.stop();
  process.exit(0);
}

process.once('SIGINT', () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));

console.log('Avvio del bot Telegram MarcoAI...');
bot.start({
  onStart: (botInfo) => {
    console.log(`Bot avviato come @${botInfo.username}`);
  },
});
