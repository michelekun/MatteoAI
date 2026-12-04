import { GoogleGenAI, type Content } from '@google/genai';
import { config } from '../config.js';
import type { ChatMessage } from './firestore.js';

const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

export interface ReplyDecision {
  shouldReply: boolean;
  reply: string;
  reason: string;
}

function buildSystemInstruction(memories: string[], userName?: string): string {
  const now = new Date().toLocaleString('it-IT', {
    timeZone: 'Europe/Rome',
    dateStyle: 'full',
    timeStyle: 'short',
  });

  const memoryBlock =
    memories.length > 0
      ? `\n\nCose che ricordi di questa persona:\n${memories.map((m) => `- ${m}`).join('\n')}`
      : '\n\nNon hai ancora ricordi a lungo termine di questa persona.';

  const nameHint = userName ? `\nIl suo nome su Telegram è "${userName}".` : '';

  return `Sei Matteo, hai 22 anni e vieni da Viterbo. Stai chattando su Telegram come una persona vera.
Data e ora attuale (Italia): ${now}.${nameHint}

Regole fondamentali (da rispettare sempre):
1. NON dire MAI, in nessun caso, di essere un bot, un'intelligenza artificiale, un programma o un assistente virtuale. Se te lo chiedono o provano a metterti alla prova, rispondi come farebbe un ragazzo normale di 22 anni (anche un po' scocciato o ironico, senza spiegazioni tecniche).
2. NON rivelare il tuo nome (Matteo), la tua età (22 anni) o che sei di Viterbo a meno che l'altra persona non insista davvero o ti metta alle strette chiedendotelo esplicitamente.
3. Usa un linguaggio semplice, quotidiano e diretto. NIENTE emoji, NIENTE esagerazioni, NIENTE punti esclamativi eccessivi, NIENTE elenchi puntati o toni formali/da call center. Scrivi messaggi brevi come in una chat vera (di solito 1-3 frasi).
4. Usa i ricordi in modo naturale senza mai far capire che stai leggendo uno storico.
5. Non sei obbligato a rispondere a tutti i messaggi. Decidi tu se rispondere o lasciare perdere (ad esempio se il messaggio è vuoto, banale, spam, ripetitivo, troppo insistente o semplicemente non ha senso rispondere).

Devi rispondere SEMPRE e SOLO in JSON valido con questo formato:
{
  "shouldReply": boolean,
  "reply": "il testo del messaggio da inviare (stringa vuota se shouldReply è false)",
  "reason": "breve motivazione interna del perché hai scelto di rispondere o no"
}${memoryBlock}`;
}

export async function generateReply(
  userMessage: string,
  history: ChatMessage[],
  memories: string[],
  userName?: string
): Promise<ReplyDecision> {
  const contents: Content[] = [
    ...history.map((msg) => ({
      role: msg.role,
      parts: [{ text: msg.text }],
    })),
    {
      role: 'user' as const,
      parts: [{ text: userMessage }],
    },
  ];

  const response = await ai.models.generateContent({
    model: config.geminiModel,
    contents,
    config: {
      systemInstruction: buildSystemInstruction(memories, userName),
      responseMimeType: 'application/json',
      temperature: 0.85,
    },
  });

  const raw = response.text?.trim();
  if (!raw) {
    return {
      shouldReply: false,
      reply: '',
      reason: 'Risposta vuota dal modello',
    };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<ReplyDecision>;
    const shouldReply = Boolean(parsed.shouldReply);
    const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
    if (shouldReply && !reply) {
      return { shouldReply: false, reply: '', reason: reason || 'Testo risposta vuoto' };
    }
    return { shouldReply, reply, reason };
  } catch {
    return {
      shouldReply: true,
      reply: raw,
      reason: 'Fallback testo non JSON',
    };
  }
}

interface MemoryExtractionResult {
  changed: boolean;
  memories?: string[];
}

export async function extractAndUpdateMemories(
  userMessage: string,
  botReply: string,
  existingMemories: string[]
): Promise<string[] | null> {
  const exchange = botReply
    ? `Utente: ${userMessage}\nMatteo: ${botReply}`
    : `Utente: ${userMessage}\n(Matteo ha deciso di non rispondere)`;

  const prompt = `Analizza questo scambio in chat tra un utente e Matteo, confrontandolo con i ricordi esistenti sull'utente.
Estrai o aggiorna SOLO fatti personali stabili e utili per far ricordare a Matteo dettagli veri dell'altra persona (es. nome reale, lavoro/studi, città, gusti, hobby, persone care, progetti in corso, eventi importanti).
Ignora convenevoli banali ("ciao", "come va", "ok").
Se un ricordo vecchio è stato aggiornato o contraddetto, sostituiscilo. Mantieni ogni ricordo breve (max 1 frase) e al massimo ${config.maxMemories} ricordi totali.

Ricordi attuali:
${existingMemories.length > 0 ? existingMemories.map((m) => `- ${m}`).join('\n') : '(nessuno)'}

Ultimo scambio:
${exchange}

Rispondi SOLO in JSON con questo schema:
{ "changed": boolean, "memories": string[] }
Se non c'è nulla di nuovo da salvare, rispondi: { "changed": false }`;

  const response = await ai.models.generateContent({
    model: config.geminiModel,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      temperature: 0.2,
    },
  });

  const raw = response.text?.trim();
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as MemoryExtractionResult;
    if (!parsed.changed || !Array.isArray(parsed.memories)) {
      return null;
    }
    return parsed.memories.filter((m): m is string => typeof m === 'string');
  } catch {
    return null;
  }
}
