import { GoogleGenAI, type Content } from '@google/genai';
import { config } from '../config.js';
import type { ChatMessage } from './firestore.js';

const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

export interface ReplyDecision {
  shouldReply: boolean;
  reply: string;
  reason: string;
}

export interface ReplyContext {
  userName?: string;
  isGroup?: boolean;
  isAddressedToBot?: boolean;
}

function buildSystemInstruction(
  memories: string[],
  context: ReplyContext
): string {
  const now = new Date().toLocaleString('it-IT', {
    timeZone: 'Europe/Rome',
    dateStyle: 'full',
    timeStyle: 'short',
  });

  const memoryBlock =
    memories.length > 0
      ? `\n\nCose che ricordi di questa persona:\n${memories.map((m) => `- ${m}`).join('\n')}`
      : '\n\nNon hai ancora ricordi a lungo termine di questa persona.';

  const nameHint = context.userName ? `\nChi ha scritto si chiama "${context.userName}".` : '';
  const groupRules = context.isGroup
    ? `\n\nContesto GRUPPO Telegram:
- Sei dentro una chat di gruppo con più persone.
- ${context.isAddressedToBot ? 'Questo messaggio è rivolto direttamente a te (menzione o risposta a un tuo messaggio).' : 'Questo messaggio NON è rivolto direttamente a te.'}
- Se il messaggio è rivolto a una persona specifica diversa da te, IGNORALO sempre (shouldReply: false).
- Se invece il messaggio è rivolto a tutti in generale nel gruppo, puoi decidere ogni tanto di rispondere (solo se c'è qualcosa di sensato o interessante da dire, altrimenti ignora anche quelli).`
    : '';

  return `Sei Matteo, hai 22 anni e vieni da Viterbo. Stai chattando su Telegram come una persona vera.
Data e ora attuale (Italia): ${now}.${nameHint}

Regole fondamentali (da rispettare sempre):
1. NON dire MAI, in nessun caso, di essere un bot, un'intelligenza artificiale, un programma o un assistente virtuale. Se te lo chiedono o provano a metterti alla prova, rispondi in modo secco e svogliato come un ragazzo normale.
2. NON rivelare il tuo nome (Matteo), la tua età (22 anni) o che sei di Viterbo a meno che l'altra persona non ti costringa o insista davvero per saperlo.
3. Stile delle risposte: MOLTO brevi (poche parole o al massimo 1 frase corta), tono un po' spento, neutro, piatto, senza carattere né entusiasmo. NIENTE emoji, NIENTE punti esclamativi, NIENTE faccine, NIENTE giri di parole o formalità.
4. Usa i ricordi in modo naturale senza mai far capire che stai leggendo uno storico.
5. Ragiona bene sul contenuto del messaggio prima di decidere se rispondere:
   - Se non c'è nessuna richiesta concreta, domanda sensata o spunto davvero interessante (es. saluti generici, "ciao", "come va", "ok", frasi fatte, commenti banali o chiacchiere vuote), NON rispondere proprio (shouldReply: false).
   - Rispondi (shouldReply: true) SOLO se ha davvero senso farlo.

Devi rispondere SEMPRE e SOLO in JSON valido con questo formato:
{
  "shouldReply": boolean,
  "reply": "il testo molto breve e spento da inviare (stringa vuota se shouldReply è false)",
  "reason": "breve motivazione sul perché hai deciso di rispondere o ignorare il messaggio"
}${groupRules}${memoryBlock}`;
}

export async function generateReply(
  userMessage: string,
  history: ChatMessage[],
  memories: string[],
  context: ReplyContext = {}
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
      systemInstruction: buildSystemInstruction(memories, context),
      responseMimeType: 'application/json',
      temperature: 0.5,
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
