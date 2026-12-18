import fs from 'node:fs';
import { initializeApp, cert, applicationDefault, getApps } from 'firebase-admin/app';
import { getFirestore, Timestamp, FieldValue, type QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { config } from '../config.js';

export interface ChatMessage {
  role: 'user' | 'model';
  text: string;
  timestamp: Date;
}

export interface UserProfile {
  firstName?: string;
  username?: string;
  memories: string[];
  thoughts: string[];
  baseMemory: string[];
  lastSummaryAtMs?: number;
}

export interface PendingVoiceInfo {
  senderId: string;
  senderName: string;
  messageId: number;
  isReplyToBot: boolean;
  timestampMs: number;
}

export interface ConversationState {
  activeStreakRemaining: number;
  lastBotReplyAtMs: number;
  inConversationMode: boolean;
  lastInterlocutorId?: string | null;
  lastTopicThreadId?: number;
  pendingVoice?: PendingVoiceInfo | null;
  messagesSentInSession?: number;
  restingUntilMs?: number;
  restEndedAtMs?: number;
  lastGroupMessageAtMs?: number;
  lastProactiveAtMs?: number;
  recentMemeUrls?: string[];
  recentBotReplyTimestampsMs?: number[];
  topicNames?: Record<string, string>;
}

export interface DelayedReplyJob {
  id: string;
  chatKey: string;
  chatId: number;
  userId: string;
  targetReplyMessageId: number;
  threadId?: number;
  userText: string;
  storedUserText: string;
  senderLabel: string;
  isGroup: boolean;
  isAddressedToBot: boolean;
  isTaggedOnQuotedMessage: boolean;
  quotedMessage?: { author: string; text: string };
  activityLevel: 'normal' | 'low';
  activeStreakRemaining: number;
  effectiveConversationMode: boolean;
  isWithinOneMinuteWindow: boolean;
  isSameInterlocutor: boolean;
  replyAfterMs: number;
}

function parseServiceAccount(raw: string): Record<string, string> {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, string>;
  }
  const decoded = Buffer.from(trimmed, 'base64').toString('utf-8');
  return JSON.parse(decoded) as Record<string, string>;
}

function normalizePrivateKey(raw: string): string {
  const key = raw.trim().replace(/^["']|["']$/g, '').replace(/\\n/g, '\n').trim();
  const begin = '-----BEGIN PRIVATE KEY-----';
  const end = '-----END PRIVATE KEY-----';
  const body = (
    key.includes(begin) && key.includes(end)
      ? key.slice(key.indexOf(begin) + begin.length, key.indexOf(end))
      : key
  ).replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g)?.join('\n') ?? body;
  return `${begin}\n${lines}\n${end}\n`;
}

function initFirebase() {
  if (getApps().length > 0) {
    return;
  }

  if (config.firebaseServiceAccountJson) {
    const serviceAccount = parseServiceAccount(config.firebaseServiceAccountJson);
    initializeApp({ credential: cert(serviceAccount) });
    return;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const rawPrivateKey = process.env.FIREBASE_PRIVATE_KEY;
  if (projectId && clientEmail && rawPrivateKey) {
    const privateKey = normalizePrivateKey(rawPrivateKey);
    initializeApp({
      credential: cert({ projectId, clientEmail, privateKey }),
    });
    return;
  }

  if (config.firebaseCredentialsPath) {
    if (!fs.existsSync(config.firebaseCredentialsPath)) {
      throw new Error(
        `File credenziali Firebase non trovato in: ${config.firebaseCredentialsPath}\n` +
          `Salva il file JSON del Service Account in quel percorso (es. firebase-credentials.json) oppure imposta FIREBASE_SERVICE_ACCOUNT.`
      );
    }
    const serviceAccount = JSON.parse(
      fs.readFileSync(config.firebaseCredentialsPath, 'utf-8')
    );
    initializeApp({ credential: cert(serviceAccount) });
    return;
  }

  initializeApp({ credential: applicationDefault() });
}

initFirebase();
const db = getFirestore();

const usersCollection = db.collection('users');
const stickersCollection = db.collection('stickers');
const delayedRepliesCollection = db.collection('delayedReplies');

export async function scheduleDelayedReply(
  job: Omit<DelayedReplyJob, 'id'>
): Promise<void> {
  await delayedRepliesCollection.add(job);
}

export async function popDueDelayedReplies(limit = 5): Promise<DelayedReplyJob[]> {
  const nowMs = Date.now();
  const snapshot = await delayedRepliesCollection
    .where('replyAfterMs', '<=', nowMs)
    .orderBy('replyAfterMs', 'asc')
    .limit(limit)
    .get();

  if (snapshot.empty) return [];

  const jobs: DelayedReplyJob[] = [];
  const batch = db.batch();
  for (const doc of snapshot.docs) {
    jobs.push({ id: doc.id, ...(doc.data() as Omit<DelayedReplyJob, 'id'>) });
    batch.delete(doc.ref);
  }
  await batch.commit();
  return jobs;
}

export async function saveSticker(
  fileUniqueId: string,
  fileId: string,
  emoji?: string
): Promise<void> {
  await stickersCollection.doc(fileUniqueId).set(
    {
      fileId,
      emoji: emoji ?? '',
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

export async function getRandomSavedSticker(): Promise<string | null> {
  const snapshot = await stickersCollection.limit(50).get();
  if (snapshot.empty) return null;
  const idx = Math.floor(Math.random() * snapshot.docs.length);
  const data = snapshot.docs[idx]?.data();
  return typeof data?.fileId === 'string' ? data.fileId : null;
}

export async function getUserProfile(userId: string): Promise<UserProfile> {
  const doc = await usersCollection.doc(userId).get();
  if (!doc.exists) {
    return { memories: [], thoughts: [], baseMemory: [] };
  }
  const data = doc.data() ?? {};
  return {
    firstName: typeof data.firstName === 'string' ? data.firstName : undefined,
    username: typeof data.username === 'string' ? data.username : undefined,
    memories: Array.isArray(data.memories)
      ? data.memories.filter((m: unknown): m is string => typeof m === 'string')
      : [],
    thoughts: Array.isArray(data.thoughts)
      ? data.thoughts.filter((t: unknown): t is string => typeof t === 'string')
      : [],
    baseMemory: Array.isArray(data.baseMemory)
      ? data.baseMemory.filter((b: unknown): b is string => typeof b === 'string')
      : [],
    lastSummaryAtMs:
      typeof data.lastSummaryAtMs === 'number' ? data.lastSummaryAtMs : undefined,
  };
}

export async function upsertUserInfo(
  userId: string,
  info: { firstName?: string; username?: string }
): Promise<void> {
  const payload: Record<string, unknown> = {
    updatedAt: FieldValue.serverTimestamp(),
  };
  if (info.firstName) payload.firstName = info.firstName;
  if (info.username) payload.username = info.username;

  await usersCollection.doc(userId).set(payload, { merge: true });
}

export async function getRecentMessages(
  userId: string,
  limit = config.historyLimit
): Promise<ChatMessage[]> {
  const snapshot = await usersCollection
    .doc(userId)
    .collection('messages')
    .orderBy('timestamp', 'desc')
    .limit(limit)
    .get();

  const messages: ChatMessage[] = snapshot.docs.map((doc: QueryDocumentSnapshot) => {
    const data = doc.data();
    const ts = data.timestamp instanceof Timestamp ? data.timestamp.toDate() : new Date();
    return {
      role: data.role === 'model' ? 'model' : 'user',
      text: typeof data.text === 'string' ? data.text : '',
      timestamp: ts,
    };
  });

  return messages.reverse();
}

export async function claimMessageProcessing(
  userId: string,
  messageId: number
): Promise<boolean> {
  const docRef = usersCollection
    .doc(userId)
    .collection('processedMessages')
    .doc(String(messageId));
  try {
    await docRef.create({
      createdAt: FieldValue.serverTimestamp(),
    });
    return true;
  } catch (err: unknown) {
    const code = (err as { code?: number | string })?.code;
    if (code === 6 || code === 'already-exists') {
      return false;
    }
    throw err;
  }
}

export async function saveSingleMessage(
  userId: string,
  role: 'user' | 'model',
  text: string
): Promise<void> {
  await usersCollection.doc(userId).collection('messages').add({
    role,
    text,
    timestamp: Timestamp.fromMillis(Date.now()),
  });
}

export async function saveMessagePair(
  userId: string,
  userText: string,
  modelText: string
): Promise<void> {
  const messagesRef = usersCollection.doc(userId).collection('messages');
  const now = Date.now();
  const batch = db.batch();

  batch.set(messagesRef.doc(), {
    role: 'user',
    text: userText,
    timestamp: Timestamp.fromMillis(now),
  });

  batch.set(messagesRef.doc(), {
    role: 'model',
    text: modelText,
    timestamp: Timestamp.fromMillis(now + 1),
  });

  await batch.commit();
}

export async function updateMemories(
  userId: string,
  memories: string[],
  thoughts?: string[]
): Promise<void> {
  const trimmedMemories = memories
    .map((m) => m.trim())
    .filter(Boolean)
    .slice(0, config.maxMemories);

  const payload: Record<string, unknown> = {
    memories: trimmedMemories,
    updatedAt: FieldValue.serverTimestamp(),
  };

  if (thoughts) {
    payload.thoughts = thoughts
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, config.maxMemories);
  }

  await usersCollection.doc(userId).set(payload, { merge: true });
}

export async function listAllChatKeys(): Promise<string[]> {
  const snapshot = await usersCollection.get();
  return snapshot.docs.map((doc: QueryDocumentSnapshot) => doc.id);
}

export async function getMessagesSince(
  chatKey: string,
  sinceMs: number
): Promise<ChatMessage[]> {
  const snapshot = await usersCollection
    .doc(chatKey)
    .collection('messages')
    .where('timestamp', '>', Timestamp.fromMillis(sinceMs))
    .orderBy('timestamp', 'asc')
    .limit(200)
    .get();

  return snapshot.docs.map((doc: QueryDocumentSnapshot) => {
    const data = doc.data();
    const ts = data.timestamp instanceof Timestamp ? data.timestamp.toDate() : new Date();
    return {
      role: data.role === 'model' ? 'model' : 'user',
      text: typeof data.text === 'string' ? data.text : '',
      timestamp: ts,
    };
  });
}

export async function appendDailySummaryToBaseMemory(
  chatKey: string,
  summary: string,
  summaryTimestampMs: number
): Promise<void> {
  const profile = await getUserProfile(chatKey);
  const updated = [...profile.baseMemory, summary.trim()].filter(Boolean).slice(-14);
  await usersCollection.doc(chatKey).set(
    {
      baseMemory: updated,
      lastSummaryAtMs: summaryTimestampMs,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

export async function getConversationState(
  chatKey: string
): Promise<ConversationState> {
  const doc = await usersCollection.doc(chatKey).get();
  if (!doc.exists) {
    return { activeStreakRemaining: 0, lastBotReplyAtMs: 0, inConversationMode: false };
  }
  const state = doc.data()?.conversationState;
  if (!state || typeof state !== 'object') {
    return { activeStreakRemaining: 0, lastBotReplyAtMs: 0, inConversationMode: false };
  }
  return {
    activeStreakRemaining:
      typeof state.activeStreakRemaining === 'number' ? state.activeStreakRemaining : 0,
    lastBotReplyAtMs:
      typeof state.lastBotReplyAtMs === 'number' ? state.lastBotReplyAtMs : 0,
    inConversationMode: Boolean(state.inConversationMode),
    lastInterlocutorId:
      typeof state.lastInterlocutorId === 'string' ? state.lastInterlocutorId : undefined,
    lastTopicThreadId:
      typeof state.lastTopicThreadId === 'number' ? state.lastTopicThreadId : undefined,
    pendingVoice:
      state.pendingVoice && typeof state.pendingVoice === 'object'
        ? (state.pendingVoice as PendingVoiceInfo)
        : null,
    messagesSentInSession:
      typeof state.messagesSentInSession === 'number' ? state.messagesSentInSession : 0,
    restingUntilMs:
      typeof state.restingUntilMs === 'number' ? state.restingUntilMs : 0,
    restEndedAtMs:
      typeof state.restEndedAtMs === 'number' ? state.restEndedAtMs : 0,
    lastGroupMessageAtMs:
      typeof state.lastGroupMessageAtMs === 'number' ? state.lastGroupMessageAtMs : 0,
    lastProactiveAtMs:
      typeof state.lastProactiveAtMs === 'number' ? state.lastProactiveAtMs : 0,
    recentMemeUrls: Array.isArray(state.recentMemeUrls)
      ? state.recentMemeUrls.filter((u: unknown): u is string => typeof u === 'string')
      : [],
    recentBotReplyTimestampsMs: Array.isArray(state.recentBotReplyTimestampsMs)
      ? state.recentBotReplyTimestampsMs.filter((n: unknown): n is number => typeof n === 'number')
      : [],
    topicNames:
      state.topicNames && typeof state.topicNames === 'object'
        ? (state.topicNames as Record<string, string>)
        : {},
  };
}

export async function updateConversationState(
  chatKey: string,
  state: Partial<ConversationState>
): Promise<void> {
  await usersCollection.doc(chatKey).set(
    {
      conversationState: state,
      updatedAt: FieldValue.serverTimestamp(),
    },
    { merge: true }
  );
}

export async function clearConversation(
  userId: string,
  alsoMemories = false
): Promise<void> {
  const messagesRef = usersCollection.doc(userId).collection('messages');
  const snapshot = await messagesRef.get();

  if (!snapshot.empty) {
    const batch = db.batch();
    snapshot.docs.forEach((doc: QueryDocumentSnapshot) => batch.delete(doc.ref));
    await batch.commit();
  }

  if (alsoMemories) {
    await usersCollection.doc(userId).set(
      {
        memories: [],
        updatedAt: FieldValue.serverTimestamp(),
      },
      { merge: true }
    );
  }
}
