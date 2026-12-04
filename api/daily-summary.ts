import type { IncomingMessage, ServerResponse } from 'node:http';

export default async function (_req: IncomingMessage, res: ServerResponse) {
  try {
    const {
      appendDailySummaryToBaseMemory,
      getMessagesSince,
      getUserProfile,
      listAllChatKeys,
    } = await import('../src/services/firestore.js');
    const { summarizeDailyConversation } = await import('../src/services/gemini.js');

    const chatKeys = await listAllChatKeys();
    const nowMs = Date.now();
    const oneDayAgoMs = nowMs - 24 * 60 * 60 * 1000;
    let summarizedCount = 0;

    for (const chatKey of chatKeys) {
      const profile = await getUserProfile(chatKey);
      const sinceMs = Math.max(profile.lastSummaryAtMs ?? 0, oneDayAgoMs);
      const messages = await getMessagesSince(chatKey, sinceMs);
      if (messages.length === 0) continue;

      const summary = await summarizeDailyConversation(messages);
      if (summary) {
        await appendDailySummaryToBaseMemory(chatKey, summary, nowMs);
        summarizedCount++;
      }
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, chatsChecked: chatKeys.length, summarizedCount }));
  } catch (err) {
    console.error('[Daily summary error]', err);
    res.statusCode = 500;
    res.end('Internal Server Error');
  }
}
