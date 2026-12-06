import type { IncomingMessage, ServerResponse } from 'node:http';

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
    const itemMatches = xml.matchAll(/<item>[\s\S]*?<title><!\[CDATA\[(.*?)\]\]><\/title>|<item>[\s\S]*?<title>(.*?)<\/title>/g);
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

export default async function (_req: IncomingMessage, res: ServerResponse) {
  try {
    const romeHour = getRomeHour();
    if (romeHour >= 2 && romeHour < 8) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'quiet_hours' }));
      return;
    }

    const { createBot } = await import('../src/bot.js');
    const {
      getConversationState,
      listAllChatKeys,
      saveSingleMessage,
      updateConversationState,
    } = await import('../src/services/firestore.js');
    const { generateProactiveStarter } = await import('../src/services/gemini.js');

    const allKeys = await listAllChatKeys();
    const groupKeys = allKeys.filter((k) => k.startsWith('group_'));
    if (groupKeys.length === 0) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'no_groups' }));
      return;
    }

    const headlines = await fetchRecentItalianNews();
    const starter = await generateProactiveStarter(headlines);
    if (!starter) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'no_starter' }));
      return;
    }

    const bot = createBot();
    const targetKey = groupKeys[Math.floor(Math.random() * groupKeys.length)];
    const chatId = Number(targetKey.replace('group_', ''));
    const state = await getConversationState(targetKey);
    if ((state.restingUntilMs ?? 0) > Date.now()) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, skipped: 'resting' }));
      return;
    }
    const threadOpt =
      typeof state.lastTopicThreadId === 'number'
        ? { message_thread_id: state.lastTopicThreadId }
        : {};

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
