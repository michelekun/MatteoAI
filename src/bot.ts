import { Bot } from 'grammy';
import { config } from './config.js';
import {
  claimMessageProcessing,
  clearConversation,
  getRecentMessages,
  getUserProfile,
  saveSingleMessage,
  updateMemories,
  upsertUserInfo,
} from './services/firestore.js';
import { extractAndUpdateMemories, generateReply } from './services/gemini.js';

const TELEGRAM_MAX_LENGTH = 4096;
const MIN_DELAY_LOCAL_MS = 30_000;
const MAX_DELAY_LOCAL_MS = 300_000; // 5 minuti in locale / VPS
const MIN_DELAY_VERCEL_MS = 15_000;
const MAX_DELAY_VERCEL_MS = 35_000; // 15-35s su Vercel per restare sotto il limite di 60s

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRandomDelayMs(): number {
  const minMs = config.isVercel ? MIN_DELAY_VERCEL_MS : MIN_DELAY_LOCAL_MS;
  const maxMs = config.isVercel ? MAX_DELAY_VERCEL_MS : MAX_DELAY_LOCAL_MS;
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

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
    await ctx.reply('ehi, dimmi');
  });

  bot.command('reset', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    await clearConversation(userId, false);
    await ctx.reply('ok, azzerata la chat recente');
  });

  bot.command('dimentica', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    await clearConversation(userId, true);
    await ctx.reply('ok, ripartiamo da zero');
  });

  bot.command('memoria', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    const profile = await getUserProfile(userId);
    if (profile.memories.length === 0) {
      await ctx.reply('niente ancora');
      return;
    }
    const list = profile.memories.map((m) => `- ${m}`).join('\n');
    await ctx.reply(list);
  });

  bot.on('message:text', async (ctx) => {
    if (!ctx.from) return;
    const userId = String(ctx.from.id);
    const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
    const chatKey = isGroup ? `group_${ctx.chat.id}` : userId;
    const userText = ctx.message.text.trim();
    if (!userText) return;

    // Evita risposte duplicate se Telegram ritenta il webhook durante il ritardo
    const claimed = await claimMessageProcessing(chatKey, ctx.message.message_id);
    if (!claimed) {
      console.log(`[Duplicate skipped] chat=${chatKey} msg=${ctx.message.message_id}`);
      return;
    }

    const botUsername = ctx.me?.username?.toLowerCase();
    const isMentioned = botUsername
      ? userText.toLowerCase().includes(`@${botUsername}`)
      : false;
    const isReplyToBot = ctx.message.reply_to_message?.from?.id === ctx.me?.id;
    const isAddressedToBot = !isGroup || isMentioned || isReplyToBot;

    const senderLabel = ctx.from.first_name || ctx.from.username || userId;
    const storedUserText = isGroup ? `[${senderLabel}]: ${userText}` : userText;

    const [profile, history] = await Promise.all([
      getUserProfile(userId),
      getRecentMessages(chatKey),
    ]);

    // Registra sempre ogni messaggio ricevuto su Firestore
    await Promise.all([
      saveSingleMessage(chatKey, 'user', storedUserText),
      upsertUserInfo(userId, {
        firstName: ctx.from.first_name,
        username: ctx.from.username,
      }),
    ]);

    const decision = await generateReply(storedUserText, history, profile.memories, {
      userName: ctx.from.first_name,
      isGroup,
      isAddressedToBot,
    });

    if (!decision.shouldReply) {
      console.log(`[Skip reply] chat=${chatKey} user=${userId} reason=${decision.reason}`);
      const memoryTask = extractAndUpdateMemories(userText, '', profile.memories)
        .then((updated) => (updated ? updateMemories(userId, updated) : undefined))
        .catch((err) => console.error('[Memory error]', err));
      if (config.isVercel) {
        await memoryTask;
      } else {
        void memoryTask;
      }
      return;
    }

    const delayMs = getRandomDelayMs();
    console.log(
      `[Reply scheduled] chat=${chatKey} user=${userId} delay=${Math.round(delayMs / 1000)}s reason=${decision.reason}`
    );
    await sleep(delayMs);

    await ctx.replyWithChatAction('typing');
    await sleep(2000);

    const chunks = splitMessage(decision.reply);
    for (let i = 0; i < chunks.length; i++) {
      await ctx.reply(chunks[i], {
        ...(i === 0 ? { reply_parameters: { message_id: ctx.message.message_id } } : {}),
      });
    }

    const persistTask = (async () => {
      try {
        await saveSingleMessage(chatKey, 'model', decision.reply);
        const updatedMemories = await extractAndUpdateMemories(
          userText,
          decision.reply,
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
