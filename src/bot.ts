import { Bot } from 'grammy';
import { config } from './config.js';
import {
  claimMessageProcessing,
  clearConversation,
  getConversationState,
  getRandomSavedSticker,
  getRecentMessages,
  getUserProfile,
  popDueDelayedReplies,
  saveSingleMessage,
  saveSticker,
  scheduleDelayedReply,
  updateConversationState,
  updateMemories,
  upsertUserInfo,
} from './services/firestore.js';
import { extractAndUpdateMemories, generateReply } from './services/gemini.js';

const TELEGRAM_MAX_LENGTH = 4096;
const MIN_DELAY_LOCAL_MS = 30_000;
const MAX_DELAY_LOCAL_MS = 300_000; // 5 minuti in locale / VPS
const MIN_DELAY_VERCEL_MS = 10_000;
const MAX_DELAY_VERCEL_MS = 22_000; // 10-22s su Vercel per lasciare margine a eventuali raffiche di messaggi sotto i 60s
const CONVERSATION_REPLY_WINDOW_MS = 60_000; // 1 minuto
const REPLY_WAVE_WINDOW_MS = 90_000; // finestra di 90s per limitare a max 1-2 risposte per raffica
const MAX_REPLIES_PER_WAVE = 2;
const STREAK_EXPIRY_MS = 30 * 60_000; // 30 minuti di inattività azzerano la streak
const TEN_MINUTES_MS = 10 * 60_000; // 10 minuti
const LONG_DELAY_PROBABILITY = 0.5; // 50% di probabilità di rispondere dopo 10 minuti
const MAX_MESSAGES_BEFORE_REST = 10;
const MIN_REST_MS = 2 * 60 * 60_000; // 2 ore
const MAX_REST_MS = 4 * 60 * 60_000; // 4 ore

const ALLOWED_TOPIC_NAMES = new Set([
  'general',
  'generale',
  'deathbattles',
  'death battles',
  'deathbattle',
  'death battle',
  'scaling & debate',
  'scaling and debate',
  'scaling',
]);

function normalizeTopicName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isAllowedTopicName(name: string): boolean {
  return ALLOWED_TOPIC_NAMES.has(normalizeTopicName(name));
}

function getTypingPauseMs(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const baseMs = 6000 + Math.floor(Math.random() * 2001); // 6-8 secondi
  const extraMs = Math.min(8000, words * 300); // +0.30s a parola fino a +8s extra
  return baseMs + extraMs;
}

function getRomeHour(): number {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Rome',
    hour: 'numeric',
    hour12: false,
  }).format(new Date());
  const hour = Number.parseInt(formatted, 10);
  return Number.isNaN(hour) ? 12 : hour % 24;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getRandomDelayMs(inConversationMode = false): number {
  if (config.isVercel && inConversationMode) {
    return Math.floor(Math.random() * (15_000 - 8_000 + 1)) + 8_000;
  }
  const minMs = config.isVercel ? MIN_DELAY_VERCEL_MS : MIN_DELAY_LOCAL_MS;
  const maxMs = config.isVercel ? MAX_DELAY_VERCEL_MS : MAX_DELAY_LOCAL_MS;
  return Math.floor(Math.random() * (maxMs - minMs + 1)) + minMs;
}

const FALLBACK_STICKER_SETS = ['HotCherry', 'Animals', 'MrCat'];

async function pickRandomSticker(bot: Bot): Promise<string | null> {
  const saved = await getRandomSavedSticker();
  if (saved) return saved;

  const setName =
    FALLBACK_STICKER_SETS[Math.floor(Math.random() * FALLBACK_STICKER_SETS.length)];
  try {
    const set = await bot.api.getStickerSet(setName);
    if (set.stickers.length > 0) {
      const idx = Math.floor(Math.random() * set.stickers.length);
      return set.stickers[idx]?.file_id ?? null;
    }
  } catch (err) {
    console.error('[Sticker fallback error]', err);
  }
  return null;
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
    if (ctx.chat.type !== 'private') return;
    await ctx.reply('Ehi, dimmi');
  });

  bot.command('reset', async (ctx) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return;
    const userId = String(ctx.from.id);
    await clearConversation(userId, false);
    await ctx.reply('Ok, azzerata la chat recente');
  });

  bot.command('dimentica', async (ctx) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return;
    const userId = String(ctx.from.id);
    await clearConversation(userId, true);
    await ctx.reply('Ok, ripartiamo da zero');
  });

  bot.command('memoria', async (ctx) => {
    if (ctx.chat.type !== 'private' || !ctx.from) return;
    const userId = String(ctx.from.id);
    const profile = await getUserProfile(userId);
    if (profile.memories.length === 0) {
      await ctx.reply('Niente ancora');
      return;
    }
    const list = profile.memories.map((m) => `- ${m}`).join('\n');
    await ctx.reply(list);
  });

  // Salva in silenzio i nomi dei topic quando vengono creati o rinominati
  bot.on(['message:forum_topic_created', 'message:forum_topic_edited'], async (ctx) => {
    const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
    if (!isGroup) return;
    const chatKey = `group_${ctx.chat.id}`;
    const threadId = ctx.message.message_thread_id;
    const topicName =
      ctx.message.forum_topic_created?.name || ctx.message.forum_topic_edited?.name;
    if (typeof threadId === 'number' && topicName) {
      const state = await getConversationState(chatKey);
      await updateConversationState(chatKey, {
        topicNames: { ...(state.topicNames ?? {}), [String(threadId)]: topicName },
      });
    }
  });

  // Raccoglie in silenzio gli sticker visti nelle chat senza rispondere
  bot.on('message:sticker', async (ctx) => {
    const sticker = ctx.message.sticker;
    if (!sticker) return;
    try {
      await saveSticker(sticker.file_unique_id, sticker.file_id, sticker.emoji);
    } catch (err) {
      console.error('[Save sticker error]', err);
    }
  });

  // Registra i messaggi vocali in attesa che Scribacchino li trascriva
  bot.on(['message:voice', 'message:audio'], async (ctx) => {
    if (!ctx.from || ctx.from.is_bot) return;
    const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
    const chatKey = isGroup ? `group_${ctx.chat.id}` : String(ctx.from.id);
    const isReplyToBot = ctx.message.reply_to_message?.from?.id === ctx.me?.id;
    const senderName = ctx.from.first_name || ctx.from.username || String(ctx.from.id);

    try {
      await updateConversationState(chatKey, {
        pendingVoice: {
          senderId: String(ctx.from.id),
          senderName,
          messageId: ctx.message.message_id,
          isReplyToBot,
          timestampMs: Date.now(),
        },
        ...(typeof ctx.message.message_thread_id === 'number'
          ? { lastTopicThreadId: ctx.message.message_thread_id }
          : {}),
      });
      console.log(`[Voice recorded, waiting for Scribacchino] chat=${chatKey} from=${senderName}`);
    } catch (err) {
      console.error('[Voice record error]', err);
    }
  });

  bot.on('message:text', async (ctx) => {
    if (!ctx.from) return;
    const requestStartMs = Date.now();
    const isGroup = ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
    const chatKey = isGroup ? `group_${ctx.chat.id}` : String(ctx.from.id);
    const userText = ctx.message.text.trim();
    if (!userText) return;

    // Ignora sempre qualsiasi comando /... (es. comandi per altri bot nei gruppi)
    if (userText.startsWith('/')) {
      return;
    }

    const replyMsg = ctx.message.reply_to_message;
    const fromNameLower = (ctx.from.first_name || '').toLowerCase();
    const fromUserLower = (ctx.from.username || '').toLowerCase();
    const isScribacchino =
      ctx.from.is_bot &&
      (fromNameLower.includes('scribacchino') ||
        fromUserLower.includes('scribacchino') ||
        Boolean(replyMsg?.voice || replyMsg?.audio));

    // Ignora altri bot che non siano Scribacchino
    if (ctx.from.is_bot && !isScribacchino) {
      return;
    }

    // Evita risposte duplicate se Telegram ritenta il webhook durante il ritardo
    const claimed = await claimMessageProcessing(chatKey, ctx.message.message_id);
    if (!claimed) {
      console.log(`[Duplicate skipped] chat=${chatKey} msg=${ctx.message.message_id}`);
      return;
    }

    // I bot Telegram non possono votare ai sondaggi: ignora sempre i tag/risposte a un sondaggio
    if (replyMsg?.poll) {
      console.log(`[Skip poll reply] chat=${chatKey} user=${ctx.from.id}`);
      return;
    }

    const preState = isScribacchino ? await getConversationState(chatKey) : null;
    const pendingVoice =
      preState?.pendingVoice && Date.now() - preState.pendingVoice.timestampMs <= 120_000
        ? preState.pendingVoice
        : null;

    if (isScribacchino && !pendingVoice && !replyMsg?.voice && !replyMsg?.audio) {
      return;
    }

    const userId = pendingVoice ? pendingVoice.senderId : String(ctx.from.id);
    const senderLabel = pendingVoice
      ? pendingVoice.senderName
      : ctx.from.first_name || ctx.from.username || userId;
    const targetReplyMessageId = pendingVoice
      ? pendingVoice.messageId
      : ctx.message.message_id;

    if (isScribacchino && pendingVoice) {
      await updateConversationState(chatKey, { pendingVoice: null });
    }

    const botUsername = ctx.me?.username?.toLowerCase();
    const isMentioned = botUsername
      ? userText.toLowerCase().includes(`@${botUsername}`)
      : false;
    const isReplyToBot = pendingVoice
      ? pendingVoice.isReplyToBot
      : replyMsg?.from?.id === ctx.me?.id;
    const isTaggedOnQuotedMessage = Boolean(isMentioned && replyMsg && !isReplyToBot);
    const isAddressedToBot = !isGroup || isMentioned || isReplyToBot;

    const quotedText = replyMsg?.text?.trim() || replyMsg?.caption?.trim();
    const quotedMessage =
      isTaggedOnQuotedMessage && quotedText
        ? {
            author: replyMsg?.from?.first_name || replyMsg?.from?.username || 'utente',
            text: quotedText,
          }
        : undefined;

    const replyTargetAuthor = isReplyToBot
      ? 'Matteo'
      : replyMsg?.from?.first_name || replyMsg?.from?.username;
    const replySnippetRaw = replyMsg?.text?.trim() || replyMsg?.caption?.trim() || '';
    const replySnippet =
      replySnippetRaw.length > 80
        ? `${replySnippetRaw.slice(0, 80)}...`
        : replySnippetRaw;

    const effectiveText = pendingVoice ? `[messaggio vocale trascritto] ${userText}` : userText;
    let storedUserText = effectiveText;
    if (isGroup) {
      if (replyMsg && replyTargetAuthor && !pendingVoice) {
        const snippetPart = replySnippet ? `: "${replySnippet}"` : '';
        storedUserText = `[${senderLabel} -> in risposta a ${replyTargetAuthor}${snippetPart}]: ${effectiveText}`;
      } else {
        storedUserText = `[${senderLabel}]: ${effectiveText}`;
      }
    }

    // Registra subito il messaggio ricevuto su Firestore
    const [profile, rawState] = await Promise.all([
      getUserProfile(userId),
      preState ? Promise.resolve(preState) : getConversationState(chatKey),
      saveSingleMessage(chatKey, 'user', storedUserText),
      upsertUserInfo(userId, {
        firstName: pendingVoice ? pendingVoice.senderName : ctx.from.first_name,
        username: pendingVoice ? undefined : ctx.from.username,
      }),
      ...(typeof ctx.message.message_thread_id === 'number'
        ? [
            updateConversationState(chatKey, {
              lastTopicThreadId: ctx.message.message_thread_id,
              lastGroupMessageAtMs: Date.now(),
            }),
          ]
        : [updateConversationState(chatKey, { lastGroupMessageAtMs: Date.now() })]),
    ]);

    // Nei gruppi divisi in topic risponde solo in Generale, Deathbattles e Scaling & Debate
    const isForumGroup = Boolean(
      isGroup && ((ctx.chat as { is_forum?: boolean }).is_forum || ctx.message.is_topic_message)
    );
    const threadId = ctx.message.message_thread_id;
    if (isForumGroup) {
      const discoveredTopicName =
        replyMsg?.forum_topic_created?.name || replyMsg?.forum_topic_edited?.name;
      const knownTopicNames = { ...(rawState.topicNames ?? {}) };
      if (typeof threadId === 'number' && discoveredTopicName) {
        knownTopicNames[String(threadId)] = discoveredTopicName;
        await updateConversationState(chatKey, { topicNames: knownTopicNames });
      }

      const isGeneralTopic = !ctx.message.is_topic_message || threadId === 1;
      if (!isGeneralTopic) {
        const topicName = typeof threadId === 'number' ? knownTopicNames[String(threadId)] : undefined;
        if (!topicName || !isAllowedTopicName(topicName)) {
          console.log(
            `[Skip topic] chat=${chatKey} threadId=${threadId} name=${topicName ?? 'unknown'}`
          );
          return;
        }
      }
    }

    // Tra le 02:00 e le 08:00 (ora italiana) non risponde mai
    const romeHour = getRomeHour();
    if (romeHour >= 2 && romeHour < 8) {
      console.log(`[Quiet hours 02-08] chat=${chatKey} hour=${romeHour}`);
      return;
    }

    const nowMs = Date.now();
    let restingUntilMs = rawState.restingUntilMs ?? 0;
    let restEndedAtMs = rawState.restEndedAtMs ?? 0;
    let messagesSentInSession = rawState.messagesSentInSession ?? 0;

    // Se ha finito di riposare, segna l'orario di risveglio per leggere solo i messaggi nuovi
    if (restingUntilMs > 0 && nowMs >= restingUntilMs) {
      restEndedAtMs = restingUntilMs;
      restingUntilMs = 0;
      messagesSentInSession = 0;
      await updateConversationState(chatKey, {
        restingUntilMs: 0,
        restEndedAtMs,
        messagesSentInSession: 0,
      });
    }

    // Se è in riposo (ha già inviato ~10 messaggi), non risponde a meno che non sia taggato su un messaggio
    if (restingUntilMs > nowMs && !isTaggedOnQuotedMessage && !isMentioned) {
      console.log(
        `[Resting] chat=${chatKey} until=${new Date(restingUntilMs).toISOString()}`
      );
      return;
    }

    const stateExpired =
      rawState.lastBotReplyAtMs > 0 && nowMs - rawState.lastBotReplyAtMs > STREAK_EXPIRY_MS;
    const activeStreakRemaining = stateExpired ? 0 : rawState.activeStreakRemaining;
    const isSameInterlocutor = !stateExpired && rawState.lastInterlocutorId === userId;
    const isWithinOneMinuteWindow =
      rawState.lastBotReplyAtMs > 0 &&
      nowMs - rawState.lastBotReplyAtMs <= CONVERSATION_REPLY_WINDOW_MS;
    const inConversationMode =
      !stateExpired &&
      (rawState.inConversationMode ||
        isSameInterlocutor ||
        (activeStreakRemaining > 0 && isWithinOneMinuteWindow));

    const effectiveConversationMode = inConversationMode;
    const activityLevel = romeHour >= 23 || romeHour < 2 ? 'low' : 'normal';

    // 50% di probabilità di rispondere dopo 10 minuti invece che dopo pochi secondi
    const useLongDelay = Math.random() < LONG_DELAY_PROBABILITY;
    if (useLongDelay && config.isVercel) {
      await scheduleDelayedReply({
        chatKey,
        chatId: ctx.chat.id,
        userId,
        targetReplyMessageId,
        ...(typeof threadId === 'number' ? { threadId } : {}),
        userText,
        storedUserText,
        senderLabel,
        isGroup,
        isAddressedToBot,
        isTaggedOnQuotedMessage,
        ...(quotedMessage ? { quotedMessage } : {}),
        activityLevel,
        activeStreakRemaining,
        effectiveConversationMode,
        isWithinOneMinuteWindow,
        isSameInterlocutor,
        replyAfterMs: Date.now() + TEN_MINUTES_MS,
      });
      console.log(`[Scheduled 10m reply] chat=${chatKey} user=${userId}`);
      return;
    }

    // Attendi PRIMA di leggere la cronologia e generare la risposta, così se arrivano più messaggi vicini
    // Matteo legge sempre la cronologia più aggiornata e non si contraddice
    const delayMs = useLongDelay
      ? TEN_MINUTES_MS
      : getRandomDelayMs(effectiveConversationMode || isWithinOneMinuteWindow);
    await sleep(delayMs);

    const [freshHistoryRaw, chatProfile, freshState] = await Promise.all([
      getRecentMessages(chatKey),
      isGroup ? getUserProfile(chatKey) : Promise.resolve(null),
      getConversationState(chatKey),
    ]);

    // Se ha già risposto a 1-2 messaggi negli ultimi 90s, non risponde a tutte le altre risposte
    const afterSleepMs = Date.now();
    const recentWaveReplies = (freshState.recentBotReplyTimestampsMs ?? []).filter(
      (ts) => afterSleepMs - ts <= REPLY_WAVE_WINDOW_MS
    );
    if (recentWaveReplies.length >= MAX_REPLIES_PER_WAVE) {
      console.log(
        `[Skip reply wave cap] chat=${chatKey} user=${userId} recentWaveReplies=${recentWaveReplies.length}`
      );
      return;
    }
    // Rimuove l'eventuale ultima copia del messaggio corrente appena salvato su Firestore per non duplicarlo nel prompt
    // e dopo un riposo ignora la vecchia conversazione leggendo solo i messaggi nuovi (a meno di tag su msg vecchio)
    const freshHistory = freshHistoryRaw.filter((m) =>
      restEndedAtMs > 0 && !isTaggedOnQuotedMessage
        ? m.timestamp.getTime() >= restEndedAtMs
        : true
    );
    for (let i = freshHistory.length - 1; i >= 0; i--) {
      if (freshHistory[i]?.role === 'user' && freshHistory[i]?.text === storedUserText) {
        freshHistory.splice(i, 1);
        break;
      }
    }
    const baseMemory = chatProfile ? chatProfile.baseMemory : profile.baseMemory;

    const decision = await generateReply(storedUserText, freshHistory, profile.memories, {
      userName: senderLabel,
      isGroup,
      isAddressedToBot,
      isTaggedOnQuotedMessage,
      quotedMessage,
      activityLevel,
      activeStreakRemaining,
      inConversationMode: effectiveConversationMode,
      isWithinOneMinuteWindow,
      isSameInterlocutor,
      thoughts: profile.thoughts,
      baseMemory,
    });

    if (!decision.shouldReply) {
      console.log(`[Skip reply] chat=${chatKey} user=${userId} reason=${decision.reason}`);
      const memoryTask = extractAndUpdateMemories(
        userText,
        '',
        profile.memories,
        profile.thoughts
      )
        .then((updated) =>
          updated ? updateMemories(userId, updated.memories, updated.thoughts) : undefined
        )
        .catch((err) => console.error('[Memory error]', err));
      if (config.isVercel) {
        await memoryTask;
      } else {
        void memoryTask;
      }
      return;
    }

    console.log(
      `[Replying] chat=${chatKey} user=${userId} delay=${Math.round(delayMs / 1000)}s streak=${activeStreakRemaining} conv=${effectiveConversationMode} win1m=${isWithinOneMinuteWindow} reason=${decision.reason}`
    );

    await ctx.replyWithChatAction('typing');
    await sleep(2000);

    if (decision.replies.length > 0) {
      for (let m = 0; m < decision.replies.length; m++) {
        if (m > 0) {
          await ctx.replyWithChatAction('typing');
          let pauseMs = getTypingPauseMs(decision.replies[m]);
          if (config.isVercel) {
            const elapsedMs = Date.now() - requestStartMs;
            const remainingBudgetMs = Math.max(0, 48_000 - elapsedMs);
            const remainingMsgs = decision.replies.length - m;
            pauseMs = Math.min(pauseMs, Math.max(1500, Math.floor(remainingBudgetMs / remainingMsgs)));
          }
          await sleep(pauseMs);
        }
        const chunks = splitMessage(decision.replies[m]);
        for (let i = 0; i < chunks.length; i++) {
          await ctx.reply(chunks[i], {
            ...(m === 0 && i === 0
              ? { reply_parameters: { message_id: targetReplyMessageId } }
              : {}),
          });
        }
      }
    }

    if (decision.sendSticker) {
      const stickerId = await pickRandomSticker(bot);
      if (stickerId) {
        await ctx.replyWithSticker(stickerId, {
          reply_parameters: { message_id: targetReplyMessageId },
        });
      }
    }

    // Calcola nuovo stato della streak / modalità conversazione / eventuale riposo dopo ~10 messaggi
    const sentCount = Math.max(1, decision.replies.length);
    const updatedSessionCount = messagesSentInSession + sentCount;
    const shouldRestNow = updatedSessionCount >= MAX_MESSAGES_BEFORE_REST;

    const nextConversationMode = shouldRestNow
      ? false
      : effectiveConversationMode || isWithinOneMinuteWindow;
    const nextStreak = shouldRestNow
      ? 0
      : activeStreakRemaining > 0
        ? Math.max(nextConversationMode ? 1 : 0, activeStreakRemaining - 1)
        : 3 + Math.floor(Math.random() * 2); // nuova streak di 3 o 4 messaggi

    const nextRestingUntilMs = shouldRestNow
      ? Date.now() +
        MIN_REST_MS +
        Math.floor(Math.random() * (MAX_REST_MS - MIN_REST_MS + 1))
      : restingUntilMs;

    if (shouldRestNow) {
      console.log(
        `[Entering rest] chat=${chatKey} sentInSession=${updatedSessionCount} until=${new Date(nextRestingUntilMs).toISOString()}`
      );
    }

    const savedBotText =
      decision.replies.length > 0 ? decision.replies.join(' | ') : '[sticker]';
    const replyTimestampMs = Date.now();
    const updatedWaveTimestamps = [
      ...(freshState.recentBotReplyTimestampsMs ?? []).filter(
        (ts) => replyTimestampMs - ts <= 120_000
      ),
      replyTimestampMs,
    ];
    const persistTask = (async () => {
      try {
        await Promise.all([
          saveSingleMessage(chatKey, 'model', savedBotText),
          updateConversationState(chatKey, {
            activeStreakRemaining: nextStreak,
            lastBotReplyAtMs: replyTimestampMs,
            inConversationMode: nextConversationMode,
            lastInterlocutorId: shouldRestNow ? null : userId,
            messagesSentInSession: shouldRestNow ? 0 : updatedSessionCount,
            restingUntilMs: nextRestingUntilMs,
            recentBotReplyTimestampsMs: updatedWaveTimestamps,
          }),
        ]);
        const updated = await extractAndUpdateMemories(
          userText,
          savedBotText,
          profile.memories,
          profile.thoughts
        );
        if (updated) {
          await updateMemories(userId, updated.memories, updated.thoughts);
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

export async function flushDueDelayedReplies(bot: Bot): Promise<number> {
  const jobs = await popDueDelayedReplies(5);
  let sentCount = 0;

  for (const job of jobs) {
    try {
      const [profile, chatProfile, freshHistoryRaw, freshState] = await Promise.all([
        getUserProfile(job.userId),
        job.isGroup ? getUserProfile(job.chatKey) : Promise.resolve(null),
        getRecentMessages(job.chatKey),
        getConversationState(job.chatKey),
      ]);

      const nowMs = Date.now();
      const recentWaveReplies = (freshState.recentBotReplyTimestampsMs ?? []).filter(
        (ts) => nowMs - ts <= REPLY_WAVE_WINDOW_MS
      );
      if (recentWaveReplies.length >= MAX_REPLIES_PER_WAVE) {
        continue;
      }

      const freshHistory = [...freshHistoryRaw];
      for (let i = freshHistory.length - 1; i >= 0; i--) {
        if (freshHistory[i]?.role === 'user' && freshHistory[i]?.text === job.storedUserText) {
          freshHistory.splice(i, 1);
          break;
        }
      }
      const baseMemory = chatProfile ? chatProfile.baseMemory : profile.baseMemory;

      const decision = await generateReply(job.storedUserText, freshHistory, profile.memories, {
        userName: job.senderLabel,
        isGroup: job.isGroup,
        isAddressedToBot: job.isAddressedToBot,
        isTaggedOnQuotedMessage: job.isTaggedOnQuotedMessage,
        quotedMessage: job.quotedMessage,
        activityLevel: job.activityLevel,
        activeStreakRemaining: job.activeStreakRemaining,
        inConversationMode: job.effectiveConversationMode,
        isWithinOneMinuteWindow: job.isWithinOneMinuteWindow,
        isSameInterlocutor: job.isSameInterlocutor,
        thoughts: profile.thoughts,
        baseMemory,
      });

      if (!decision.shouldReply) continue;

      await bot.api.sendChatAction(job.chatId, 'typing', {
        ...(typeof job.threadId === 'number' ? { message_thread_id: job.threadId } : {}),
      });
      await sleep(2000);

      for (let m = 0; m < decision.replies.length; m++) {
        if (m > 0) {
          await bot.api.sendChatAction(job.chatId, 'typing', {
            ...(typeof job.threadId === 'number' ? { message_thread_id: job.threadId } : {}),
          });
          await sleep(Math.min(getTypingPauseMs(decision.replies[m]), 6000));
        }
        const chunks = splitMessage(decision.replies[m]);
        for (let i = 0; i < chunks.length; i++) {
          await bot.api.sendMessage(job.chatId, chunks[i], {
            ...(typeof job.threadId === 'number' ? { message_thread_id: job.threadId } : {}),
            ...(m === 0 && i === 0
              ? { reply_parameters: { message_id: job.targetReplyMessageId } }
              : {}),
          });
        }
      }

      if (decision.sendSticker) {
        const stickerId = await pickRandomSticker(bot);
        if (stickerId) {
          await bot.api.sendSticker(job.chatId, stickerId, {
            ...(typeof job.threadId === 'number' ? { message_thread_id: job.threadId } : {}),
            reply_parameters: { message_id: job.targetReplyMessageId },
          });
        }
      }

      const savedBotText =
        decision.replies.length > 0 ? decision.replies.join(' | ') : '[sticker]';
      const replyTimestampMs = Date.now();
      const updatedWaveTimestamps = [
        ...(freshState.recentBotReplyTimestampsMs ?? []).filter(
          (ts) => replyTimestampMs - ts <= 120_000
        ),
        replyTimestampMs,
      ];

      await Promise.all([
        saveSingleMessage(job.chatKey, 'model', savedBotText),
        updateConversationState(job.chatKey, {
          activeStreakRemaining: Math.max(0, (freshState.activeStreakRemaining ?? 1) - 1),
          lastBotReplyAtMs: replyTimestampMs,
          recentBotReplyTimestampsMs: updatedWaveTimestamps,
          lastInterlocutorId: job.userId,
        }),
      ]);
      sentCount++;
    } catch (err) {
      console.error('[Delayed reply job error]', err);
    }
  }

  return sentCount;
}
