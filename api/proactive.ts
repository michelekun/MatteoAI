import type { IncomingMessage, ServerResponse } from 'node:http';

const INACTIVITY_THRESHOLD_MS = 30 * 60_000; // 30 minuti
const PROACTIVE_COOLDOWN_MS = 3 * 60 * 60_000; // almeno 3 ore tra un messaggio proattivo e l'altro
const ANIME_MEME_SUBREDDITS = ['animemes', 'goodanimemes'];

function getRomeHour(): number {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Rome',
    hour: 'numeric',
    hour12: false,
  }).format(new Date());
  const hour = Number.parseInt(formatted, 10);
  return Number.isNaN(hour) ? 12 : hour % 24;
}

async function fetchRecentItalianNews(): Promise<string[]> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch('https://news.google.com/rss?hl=it&gl=IT&ceid=IT:it', {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const xml = await res.text();

    const titles: string[] = [];
    const itemMatches = xml.matchAll(
      /<item>[\s\S]*?<title><!\[CDATA\[(.*?)\]\]><\/title>|<item>[\s\S]*?<title>(.*?)<\/title>/g
    );
    for (const m of itemMatches) {
      const raw = (m[1] || m[2] || '').trim();
      if (raw && !raw.toLowerCase().includes('google news')) {
        titles.push(raw.replace(/&amp;/g, '&').replace(/&quot;/g, '"'));
      }
      if (titles.length >= 6) break;
    }
    return titles;
  } catch {
    return [];
  }
}

interface RedditMeme {
  url: string;
  title: string;
}

async function fetchAnimeMeme(excludeUrls: string[]): Promise<RedditMeme | null> {
  const subreddit =
    ANIME_MEME_SUBREDDITS[Math.floor(Math.random() * ANIME_MEME_SUBREDDITS.length)];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`https://www.reddit.com/r/${subreddit}/hot.json?limit=25`, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'MatteoAIBot/1.0 (Telegram group helper)',
      },
    });
    clearTimeout(timer);
    if (!res.ok) return null;

    const json = (await res.json()) as {
      data?: {
        children?: Array<{
          data?: {
            over_18?: boolean;
            stickied?: boolean;
            url?: string;
            title?: string;
          };
        }>;
      };
    };

    const excluded = new Set(excludeUrls);
    const candidates = (json.data?.children ?? [])
      .map((c) => c.data)
      .filter((p): p is { over_18?: boolean; stickied?: boolean; url: string; title: string } => {
        if (!p || p.over_18 || p.stickied || !p.url || !p.title) return false;
        if (excluded.has(p.url)) return false;
        return /\.(jpg|jpeg|png|webp)$/i.test(p.url);
      });

    if (candidates.length === 0) return null;
    const picked = candidates[Math.floor(Math.random() * candidates.length)];
    return { url: picked.url, title: picked.title };
  } catch {
    return null;
  }
}

export default async function (_req: IncomingMessage, res: ServerResponse) {
  try {
    const romeHour = getRomeHour();
    if (romeHour >= 2 && romeHour < 8) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'quiet_hours' }));
      return;
    }

    const { createBot, flushDueDelayedReplies } = await import('../src/bot.js');
    const {
      getConversationState,
      getRecentMessages,
      listAllChatKeys,
      saveSingleMessage,
      updateConversationState,
    } = await import('../src/services/firestore.js');
    const { generateProactiveStarter } = await import('../src/services/gemini.js');

    const bot = createBot();
    const delayedSent = await flushDueDelayedReplies(bot);

    const allKeys = await listAllChatKeys();
    const groupKeys = allKeys.filter((k) => k.startsWith('group_'));
    if (groupKeys.length === 0) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, delayedSent, skipped: 'no_groups' }));
      return;
    }

    const targetKey = groupKeys[Math.floor(Math.random() * groupKeys.length)];
    const chatId = Number(targetKey.replace('group_', ''));
    const nowMs = Date.now();
    const [state, recentHistory] = await Promise.all([
      getConversationState(targetKey),
      getRecentMessages(targetKey, 10),
    ]);

    // Non scrive se è in riposo o se ha già mandato un messaggio proattivo da meno di 3 ore
    if ((state.restingUntilMs ?? 0) > nowMs) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'resting' }));
      return;
    }

    if (nowMs - (state.lastProactiveAtMs ?? 0) < PROACTIVE_COOLDOWN_MS) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'proactive_cooldown' }));
      return;
    }

    // Non manda mai due messaggi uguali/consecutivi se l'ultimo messaggio nel gruppo è già suo
    const lastMessage = recentHistory[recentHistory.length - 1];
    if (lastMessage?.role === 'model') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'last_message_already_from_bot' }));
      return;
    }

    // Aumenta la probabilità se il gruppo è inattivo da almeno 30 minuti (75% vs 15%)
    const lastActivityMs = Math.max(state.lastGroupMessageAtMs ?? 0, state.lastBotReplyAtMs ?? 0);
    const isInactive = lastActivityMs === 0 || nowMs - lastActivityMs >= INACTIVITY_THRESHOLD_MS;
    const probability = romeHour >= 23 || romeHour < 2 ? (isInactive ? 0.25 : 0.05) : isInactive ? 0.75 : 0.15;

    if (Math.random() > probability) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'probability_roll', isInactive }));
      return;
    }

    const threadOpt =
      typeof state.lastTopicThreadId === 'number'
        ? { message_thread_id: state.lastTopicThreadId }
        : {};

    // ~30% di probabilità di postare un meme anime da Reddit (se disponibile e non già mandato)
    if (Math.random() < 0.3) {
      const meme = await fetchAnimeMeme(state.recentMemeUrls ?? []);
      if (meme) {
        await bot.api.sendPhoto(chatId, meme.url, threadOpt);
        const savedMemeText = `[Meme Reddit inviato: ${meme.title}]`;
        const updatedMemes = [...(state.recentMemeUrls ?? []), meme.url].slice(-30);
        await Promise.all([
          saveSingleMessage(targetKey, 'model', savedMemeText),
          updateConversationState(targetKey, {
            activeStreakRemaining: 3,
            lastBotReplyAtMs: Date.now(),
            lastProactiveAtMs: Date.now(),
            inConversationMode: false,
            recentMemeUrls: updatedMemes,
          }),
        ]);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, targetKey, type: 'meme', meme }));
        return;
      }
    }

    const recentBotMessages = recentHistory
      .filter((m) => m.role === 'model')
      .map((m) => m.text)
      .slice(-5);
    const headlines = await fetchRecentItalianNews();
    const starter = await generateProactiveStarter(headlines, recentBotMessages);
    if (!starter) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'no_starter' }));
      return;
    }

    let savedText = '';
    if (starter.type === 'poll') {
      await bot.api.sendPoll(chatId, starter.question, starter.options, {
        is_anonymous: false,
        ...threadOpt,
      });
      savedText = `[Sondaggio inviato: ${starter.question} (${starter.options.join(' / ')})]`;
    } else {
      await bot.api.sendMessage(chatId, starter.text, threadOpt);
      savedText = starter.text;
    }

    await Promise.all([
      saveSingleMessage(targetKey, 'model', savedText),
      updateConversationState(targetKey, {
        activeStreakRemaining: 3,
        lastBotReplyAtMs: Date.now(),
        lastProactiveAtMs: Date.now(),
        inConversationMode: false,
      }),
    ]);

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, targetKey, starter }));
  } catch (err) {
    console.error('[Proactive starter error]', err);
    res.statusCode = 500;
    res.end('Internal Server Error');
  }
}
