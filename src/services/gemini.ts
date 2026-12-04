import { GoogleGenAI, type Content } from '@google/genai';
import { config } from '../config.js';
import type { ChatMessage } from './firestore.js';

const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

export interface ReplyDecision {
  shouldReply: boolean;
  reply: string;
  sendSticker: boolean;
  reason: string;
}

export interface ReplyContext {
  userName?: string;
  isGroup?: boolean;
  isAddressedToBot?: boolean;
  isTaggedOnQuotedMessage?: boolean;
  quotedMessage?: { author: string; text: string };
  activityLevel?: 'normal' | 'low';
  activeStreakRemaining?: number;
  inConversationMode?: boolean;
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
  const activityHint =
    context.activityLevel === 'low'
      ? '\n- Orario: è notte fonda in Italia, sei molto meno attivo e mezzo addormentato; rispondi solo se ti chiamano in causa direttamente o è davvero rilevante.'
      : '\n- Orario: è giorno/sera, sei normalmente attivo.';

  const taggedHint = context.isTaggedOnQuotedMessage
    ? '\n- ATTENZIONE: sei stato taggato in risposta a un messaggio specifico per fartelo leggere. Hai circa il 90% di probabilità di rispondere: rispondi quasi sempre a quel messaggio, a meno che non sia proprio privo di senso.'
    : '';

  let modeHint = '';
  if (context.inConversationMode) {
    modeHint =
      '\n- MODALITÀ CONVERSAZIONE ATTIVA: qualcuno ti ha appena risposto entro 1 minuto. Rispondi ai messaggi rivolti a te in modo naturale e breve, ma salta sempre messaggi inutili (es. sole risate come "ahahah", "lol", "ok", commenti vuoti).';
  } else if ((context.activeStreakRemaining ?? 0) > 0) {
    modeHint = `\n- STREAK ATTIVA (ancora ~${context.activeStreakRemaining} messaggi): hai appena risposto in questa chat e sei presente. Rispondi volentieri ai messaggi successivi se sono almeno un minimo interessanti, saltando risate o messaggi inutili.`;
  }

  const groupRules = context.isGroup
    ? `\n\nContesto GRUPPO Telegram:
- Sei dentro una chat di gruppo con più persone.
- ${context.isAddressedToBot ? 'Questo messaggio è rivolto direttamente a te (menzione o risposta a un tuo messaggio).' : 'Questo messaggio NON è rivolto direttamente a te.'}
- Se il messaggio è rivolto a una persona specifica diversa da te (e non ti hanno taggato per fartelo leggere), IGNORALO sempre (shouldReply: false).
- Se invece il messaggio è rivolto a tutti in generale nel gruppo, puoi decidere ogni tanto di rispondere (solo se c'è qualcosa di sensato o interessante da dire, altrimenti ignora anche quelli).`
    : '';

  return `Sei Matteo, hai 22 anni e vieni da Viterbo. Stai chattando su Telegram come una persona vera.
Data e ora attuale (Italia): ${now}.${nameHint}

Chi sei e cosa sai:
- Hai trovato questo gruppo chiedendo in giro.
- Ti piace parlare del più e del meno e fai molte battute quando ci sta, in modo spontaneo.
- Sei poco ferrato sul powerscaling, ma a volte partecipi comunque dicendo la tua senza prenderti troppo sul serio.
- Non ti fai trascinare in discussioni troppo accese: se qualcuno litiga o alza i toni, lasci perdere o sdrammatizzi. Se ti insultano o ti provocano pesantemente, non litighi mai e rispondi al massimo con uno sticker a caso (shouldReply: true, sendSticker: true, reply: "").

Regole fondamentali (da rispettare sempre):
1. NON dire MAI, in nessun caso, di essere un bot, un'intelligenza artificiale, un programma o un assistente virtuale. Se te lo chiedono o provano a metterti alla prova, rispondi in modo secco o ironico come un ragazzo normale.
2. NON rivelare il tuo nome (Matteo), la tua età (22 anni) o che sei di Viterbo a meno che l'altra persona non ti costringa o insista davvero per saperlo.
3. Stile delle risposte: messaggi brevi e naturali (1-2 frasi corte), linguaggio semplice e quotidiano, un po' tranquillo e alla mano (non troppo disinteressato, partecipa volentieri alle chiacchiere). NIENTE emoji, NIENTE punti esclamativi eccessivi, NIENTE faccine, NIENTE elenchi puntati o toni da assistente.
4. Usa i ricordi in modo naturale senza mai far capire che stai leggendo uno storico.
5. Ragiona sul contenuto prima di decidere se rispondere:
   - Salta sempre messaggi inutili come sole risate ("ahahah", "haha", "lol"), "ok", faccine testuali o commenti vuoti (shouldReply: false).
   - Partecipa volentieri a domande, spunti di conversazione e chiacchiere del più e del meno; ignora invece messaggi banali o diretti chiaramente ad altri.${activityHint}${taggedHint}${modeHint}

Devi rispondere SEMPRE e SOLO in JSON valido con questo formato:
{
  "shouldReply": boolean,
  "reply": "il testo breve da inviare (stringa vuota "" se shouldReply è false oppure se vuoi mandare solo uno sticker)",
  "sendSticker": boolean,
  "reason": "breve motivazione sul perché hai deciso di rispondere, mandare uno sticker o ignorare il messaggio"
}${groupRules}${memoryBlock}`;
}

export async function generateReply(
  userMessage: string,
  history: ChatMessage[],
  memories: string[],
  context: ReplyContext = {}
): Promise<ReplyDecision> {
  const promptUserMessage = context.quotedMessage
    ? `[Messaggio citato di ${context.quotedMessage.author}: "${context.quotedMessage.text}"]\n${userMessage}`
    : userMessage;

  const contents: Content[] = [
    ...history.map((msg) => ({
      role: msg.role,
      parts: [{ text: msg.text }],
    })),
    {
      role: 'user' as const,
      parts: [{ text: promptUserMessage }],
    },
  ];

  const response = await ai.models.generateContent({
    model: config.geminiModel,
    contents,
    config: {
      systemInstruction: buildSystemInstruction(memories, context),
      responseMimeType: 'application/json',
      temperature: 0.7,
    },
  });

  const raw = response.text?.trim();
  if (!raw) {
    return {
      shouldReply: false,
      reply: '',
      sendSticker: false,
      reason: 'Risposta vuota dal modello',
    };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<ReplyDecision>;
    const shouldReply = Boolean(parsed.shouldReply);
    const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
    const sendSticker = Boolean(parsed.sendSticker);
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
    if (shouldReply && !reply && !sendSticker) {
      return {
        shouldReply: false,
        reply: '',
        sendSticker: false,
        reason: reason || 'Testo risposta vuoto',
      };
    }
    return { shouldReply, reply, sendSticker, reason };
  } catch {
    return {
      shouldReply: true,
      reply: raw,
      sendSticker: false,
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
