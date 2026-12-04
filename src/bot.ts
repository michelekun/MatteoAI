import { Bot } from 'grammy';
import { config } from './config.js';
import {
  clearConversation,
  getRecentMessages,
  getUserProfile,
  saveMessagePair,
  updateMemories,
  upsertUserInfo,
} from './services/firestore.js';
import { extractAndUpdateMemories, generateReply } from './services/gemini.js';

const TELEGRAM_MAX_LENGTH = 4096;

function splitMessage(text: string): string[] {
  if (text.length <= TELEGRAM_MAX_LENGTH) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += TELEGRAM_MAX_LENGTH) {
    chunks.push(text.slice(i, i + TELEGRAM_MAX_LENGTH));
  }
  return chunks;
}

export function createBot(): Bot {
  const bot = new Bot(config.telegramBotToken);

  bot.command('start', async (ctx) => {
    const name = ctx.from?.first_name;
    const greeting = name
      ? `Ehi ${name}! Che bello sentirti, come va oggi?`
      : 'Ehi! Che bello sentirti, come va oggi?';
    await ctx.reply(greeting);
  });

  bot.command('reset', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    await clearConversation(userId, false);
    await ctx.reply('Ok, ho ripulito la chat recente — ma i ricordi su di te li tengo sempre a mente!');
  });

  bot.command('dimentica', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    await clearConversation(userId, true);
    await ctx.reply('Fatto, ripartiamo da zero come se ci fossimo appena conosciuti.');
  });

  bot.command('memoria', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    const profile = await getUserProfile(userId);
    if (profile.memories.length === 0) {
      await ctx.reply('Non ho ancora salvato ricordi su di te — parliamo un po\'!');
      return;
    }
    const list = profile.memories.map((m) => `• ${m}`).join('\n');
    await ctx.reply(`Ecco cosa ricordo di te:\n\n${list}`);
  });

  bot.on('message:text', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    const userText = ctx.message.text.trim();
    if (!userText) return;

    await ctx.replyWithChatAction('typing');

    const [profile, history] = await Promise.all([
      getUserProfile(userId),
      getRecentMessages(userId),
    ]);

    const reply = await generateReply(
      userText,
      history,
      profile.memories,
      ctx.from.first_name
    );

    for (const chunk of splitMessage(reply)) {
      await ctx.reply(chunk);
    }

    // Su Vercel (serverless) dobbiamo attendere il salvataggio prima che la funzione termini;
    // in locale può girare in background per rispondere ancora più velocemente.
    const persistTask = (async () => {
      try {
        await Promise.all([
          saveMessagePair(userId, userText, reply),
          upsertUserInfo(userId, {
            firstName: ctx.from.first_name,
            username: ctx.from.username,
          }),
        ]);

        const updatedMemories = await extractAndUpdateMemories(
          userText,
          reply,
          profile.memories
        );
        if (updatedMemories) {
          await updateMemories(userId, updatedMemories);
        }
      } catch (err) {
        console.error('[Background memory error]', err);
      }
    })();

    if (config.isVercel) {
      await persistTask;
    } else {
      void persistTask;
    }
  });

  bot.catch((err) => {
    console.error('[Bot error]', err.error);
  });

  return bot;
}
