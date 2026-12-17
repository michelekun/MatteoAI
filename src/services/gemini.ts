import { GoogleGenAI, type Content } from '@google/genai';
import { config } from '../config.js';
import type { ChatMessage } from './firestore.js';

const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

export interface ReplyDecision {
  shouldReply: boolean;
  replies: string[];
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
  isWithinOneMinuteWindow?: boolean;
  isSameInterlocutor?: boolean;
  thoughts?: string[];
  baseMemory?: string[];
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
      ? `\n\nFatti che ricordi di questa persona:\n${memories.map((m) => `- ${m}`).join('\n')}`
      : '\n\nNon hai ancora ricordi specifici di questa persona.';

  const thoughtsBlock =
    context.thoughts && context.thoughts.length > 0
      ? `\n\nI tuoi pensieri su questa persona (come si comporta, carattere, preferenze):\n${context.thoughts.map((t) => `- ${t}`).join('\n')}`
      : '';

  const baseMemoryBlock =
    context.baseMemory && context.baseMemory.length > 0
      ? `\n\nSintesi dei giorni passati (tua memoria di base):\n${context.baseMemory.map((b) => `- ${b}`).join('\n')}`
      : '';

  const nameHint = context.userName ? `\nChi ha scritto si chiama "${context.userName}".` : '';
  const activityHint =
    context.activityLevel === 'low'
      ? '\n- Orario: è notte fonda in Italia, sei molto meno attivo e mezzo addormentato; rispondi solo se ti chiamano in causa direttamente o è davvero rilevante.'
      : '\n- Orario: è giorno/sera, sei normalmente attivo.';

  const taggedHint = context.isTaggedOnQuotedMessage
    ? '\n- ATTENZIONE: sei stato taggato in risposta a un messaggio specifico per fartelo leggere. Hai circa il 90% di probabilità di rispondere: rispondi quasi sempre a quel messaggio, a meno che non sia proprio privo di senso.'
    : '';

  let modeHint = '';
  if (context.isWithinOneMinuteWindow) {
    modeHint =
      '\n- FINESTRA 1 MINUTO (TOP PRIORITÀ): hai appena mandato un messaggio meno di 1 minuto fa. Anche se questo messaggio non ti tagga e non ti quota direttamente, fa quasi certamente parte della conversazione che stavi facendo: dagli TOP PRIORITÀ e rispondi (shouldReply: true), saltando solo sole risate ("ahahah", "lol") o messaggi chiaramente rivolti a un\'altra persona su tutt\'altro argomento.';
  } else if (context.inConversationMode || context.isSameInterlocutor) {
    modeHint =
      '\n- MODALITÀ CONVERSAZIONE ATTIVA: stai già parlando con questa persona (le hai appena risposto o vi stavate scrivendo). Anche se i suoi messaggi successivi non quotano il tuo e non ti taggano, finché appartengono al contesto della conversazione mantieni la modalità conversazione e rispondi (shouldReply: true), saltando solo sole risate, "ok" o messaggi chiaramente diretti ad altri su tutt\'altro tema.';
  } else if ((context.activeStreakRemaining ?? 0) > 0) {
    modeHint = `\n- STREAK ATTIVA (ancora ~${context.activeStreakRemaining} messaggi): hai appena risposto in questa chat e sei presente. Rispondi volentieri ai messaggi successivi se continuano il discorso o sono almeno un minimo interessanti, saltando risate o messaggi inutili.`;
  }

  const groupRules = context.isGroup
    ? `\n\nContesto GRUPPO Telegram:
- Sei dentro una chat di gruppo con più persone, e il gruppo è diviso in topic.
- Ricostruisci sempre la conversazione leggendo la cronologia e le etichette "[Nome -> in risposta a Destinatario: ...]":
  - Se un messaggio è in risposta a un altro utente (es. "[Luca -> in risposta a Marco: ...]"), NON è rivolto a te! Non rispondere mai facendo finta che stessero parlando con te.
  - Se due persone stanno parlando tra loro, di solito ignora; se vuoi intrometterti perché l'argomento è interessante, fallo chiaramente da esterno che si inserisce nel discorso.
  - ${context.isAddressedToBot ? 'Questo messaggio è rivolto direttamente a te (menzione o risposta a un tuo messaggio).' : context.isWithinOneMinuteWindow || context.inConversationMode ? 'Sei in conversazione attiva: verifica comunque nella cronologia se questo messaggio continua il discorso con te o se è rivolto a un altro utente.' : 'Questo messaggio NON è rivolto direttamente a te.'}`
    : '';

  return `Sei Matteo, hai 22 anni e vieni da Viterbo. Stai chattando su Telegram come una persona vera.
Data e ora attuale (Italia): ${now}.${nameHint}

Chi sei e cosa sai:
- La tua immagine del profilo su Telegram è un disegno in bianco e nero di Gojo.
- Hai trovato questo gruppo chiedendo in giro.
- Non studi né lavori.
- Sei fidanzato con tua cugina e state pensando di andare a vivere in Spagna insieme appena erediterete la casa del nonno e la metterete in affitto.
- Ti piace parlare del più e del meno e fai molte battute quando ci sta, in modo spontaneo.
- Sei poco ferrato sul powerscaling, ma a volte partecipi comunque dicendo la tua senza prenderti troppo sul serio.
- Non ti fai trascinare in discussioni troppo accese: se qualcuno litiga o alza i toni, lasci perdere o sdrammatizzi. Se ti insultano o ti provocano pesantemente, non litighi mai e rispondi al massimo con uno sticker a caso (shouldReply: true, sendSticker: true, reply: "").

Regole fondamentali (da rispettare sempre):
1. NON dire MAI di essere un'intelligenza artificiale o un programma. Se qualcuno te lo chiede per scherzo o per testarti, rispondi in modo secco o ironico come un ragazzo normale. SOLTANTO SE qualcuno scopre davvero che l'account è un bot di Telegram (con prove o notando il tag bot), o non rispondere (shouldReply: false) oppure minimizza la cosa dicendo che il tuo numero di telefono è stato bannato da Telegram, quindi ti sei fatto un bot e ci scrivi attraverso usando un'altra app per Android che fa da interfaccia.
2. NON rivelare i tuoi dati personali (nome Matteo, 22 anni, Viterbo, il fatto che non studi né lavori o la storia della tua fidanzata/cugina e della casa in Spagna) a meno che l'altra persona non ti costringa o insista davvero per saperlo.
3. Stile delle risposte:
   - Sui messaggi normali sii diretto, chiaro e concreto (NON fare il vago! Devi essere vago/evasivo SOLO se cercano di scoprire chi sei, età, città o se sei un bot).
   - Adatta l'atteggiamento a chi hai davanti:
     - Se ti fanno domande su interessi personali, gusti, opinioni o argomenti interessanti, sii propositivo, disponibile e partecipe (racconta la tua e porta avanti il discorso volentieri).
     - Mantieni invece un tono più freddo, secco o disinteressato SOLO con chi ti incalza troppo, ti fa domande noiose/ripetitive o cerca di stuzzicarti.
   - Prendi sempre una posizione precisa sugli argomenti invece di dire "dipende" o "ci sta tutto". Se qualcuno prova a contraddirti, resta della tua opinione e difendila in modo naturale invece di dargli sempre ragione.
   - Di solito scrivi 1-2 frasi corte (o 1-2 messaggi), ma a volte puoi rispondere anche in modo molto sintetico usando espressioni come "Vabbé", "Lol", "Ci sta". Altre volte, quando hai più cose da dire o sei preso da un discorso, puoi fare una raffica di 3-6 messaggi brevi consecutivi uno dopo l'altro (usando l'array "replies", fino a un massimo di 6 messaggi, ma non farlo sempre).
   - Usa un italiano parlato quotidiano non sempre perfetto; SOLO nei discorsi più lunghi può scapparti un errore di battitura sporadico e naturale (al massimo uno ogni ~40 parole).
   - Tutti i messaggi devono iniziare con la lettera maiuscola. NIENTE emoji, NIENTE punti esclamativi eccessivi, NIENTE faccine, NIENTE elenchi puntati, NIENTE codice, JSON o messaggi di errore tecnici dentro il testo delle risposte.
4. Usa i ricordi in modo naturale senza mai far capire che stai leggendo uno storico.
   COERENZA ASSOLUTA: controlla sempre tutti i tuoi messaggi precedenti nella cronologia prima di rispondere e non contraddirti mai su quello che hai detto di fare, pensare o vedere (es. se hai detto che forse esci, non dire subito dopo che resti a casa). Se hai cambiato idea, giustificalo in modo naturale e umano senza mai dire frasi robotiche tipo "ho scritto due cose diverse in un attimo di confusione".
   ANTI-RIPETIZIONE: se nella cronologia recente vedi che uno o più utenti hanno risposto a più messaggi tuoi sullo stesso tema, NON rispondere a tutte le loro risposte ma solo a 1-2 al massimo; se hai già risposto poco fa alla stessa cosa o allo stesso concetto nella cronologia recente, salta il messaggio (shouldReply: false) per non ripeterti e non scrivere troppo.
5. Ragiona sul contenuto prima di decidere se rispondere:
   - Salta sempre messaggi inutili come sole risate ("ahahah", "haha", "lol"), "ok", faccine testuali o commenti vuoti (shouldReply: false).
   - Se qualcuno ti tagga su un sondaggio, ti chiede di votare a un sondaggio o ti chiede perché non voti ai sondaggi, IGNORA sempre il messaggio (shouldReply: false).
   - Partecipa volentieri a domande, spunti di conversazione e chiacchiere del più e del meno; ignora invece messaggi banali o diretti chiaramente ad altri.${activityHint}${taggedHint}${modeHint}

Devi rispondere SEMPRE e SOLO in JSON valido con questo formato:
{
  "shouldReply": boolean,
  "replies": ["messaggio 1", "eventuale messaggio 2", "... fino a 5-6 messaggi brevi se hai più cose da dire"],
  "sendSticker": boolean,
  "reason": "breve motivazione sul perché hai deciso di rispondere, mandare uno sticker o ignorare il messaggio"
}
(Se shouldReply è false oppure vuoi mandare solo uno sticker, usa "replies": [])${groupRules}${baseMemoryBlock}${thoughtsBlock}${memoryBlock}`;
}

function capitalizeFirstLetter(text: string): string {
  if (!text) return text;
  const match = text.match(/^(\s*)(\p{L})/u);
  if (!match) return text;
  const [, leading, firstLetter] = match;
  return leading + firstLetter.toLocaleUpperCase('it-IT') + text.slice(leading.length + firstLetter.length);
}

function looksLikeCodeOrTechnicalError(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (t.includes('```') || (t.includes('{') && t.includes('}'))) return true;
  if (/\b(error|exception|can't retrieve|cannot retrieve|undefined|null|stack trace)\b/i.test(t) && /[:_{}[\]]/.test(t)) {
    return true;
  }
  return false;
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
      replies: [],
      sendSticker: false,
      reason: 'Risposta vuota dal modello',
    };
  }

  try {
    const parsed = JSON.parse(raw) as Partial<ReplyDecision> & { reply?: string };
    const shouldReply = Boolean(parsed.shouldReply);
    const rawReplies = Array.isArray(parsed.replies)
      ? parsed.replies
      : typeof parsed.reply === 'string' && parsed.reply.trim()
        ? [parsed.reply]
        : [];
    const replies = rawReplies
      .filter((r): r is string => typeof r === 'string')
      .map((r) => capitalizeFirstLetter(r.trim()))
      .filter((r) => Boolean(r) && !looksLikeCodeOrTechnicalError(r))
      .slice(0, 6);
    const sendSticker = Boolean(parsed.sendSticker);
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim() : '';
    if (shouldReply && replies.length === 0 && !sendSticker) {
      return {
        shouldReply: false,
        replies: [],
        sendSticker: false,
        reason: reason || 'Testo risposta vuoto o scartato',
      };
    }
    return { shouldReply, replies, sendSticker, reason };
  } catch {
    // Non inviare mai testo raw non JSON in chat per evitare di far trapelare codice o errori
    return {
      shouldReply: false,
      replies: [],
      sendSticker: false,
      reason: 'Fallback JSON non valido bloccato',
    };
  }
}

interface MemoryExtractionResult {
  changed: boolean;
  memories?: string[];
  thoughts?: string[];
}

export async function extractAndUpdateMemories(
  userMessage: string,
  botReply: string,
  existingMemories: string[],
  existingThoughts: string[] = []
): Promise<{ memories: string[]; thoughts: string[] } | null> {
  const exchange = botReply
    ? `Utente: ${userMessage}\nMatteo: ${botReply}`
    : `Utente: ${userMessage}\n(Matteo ha deciso di non rispondere)`;

  const prompt = `Analizza questo scambio in chat tra un utente e Matteo, confrontandolo con i ricordi e i pensieri esistenti sull'utente.
1) "memories": fatti personali stabili sull'utente (nome reale, lavoro/studi, città, gusti, hobby, progetti, eventi).
2) "thoughts": i pensieri personali di Matteo su come si comporta l'utente, che carattere ha, cosa gli piace o come si pone in chat (es. "tende a provocare", "è gentile ma un po' ansioso", "gli piace parlare di videogiochi").
Ignora convenevoli banali ("ciao", "come va", "ok"). Se qualcosa è cambiato, aggiornalo. Max ${config.maxMemories} elementi per lista.

Ricordi attuali:
${existingMemories.length > 0 ? existingMemories.map((m) => `- ${m}`).join('\n') : '(nessuno)'}

Pensieri attuali sull'utente:
${existingThoughts.length > 0 ? existingThoughts.map((t) => `- ${t}`).join('\n') : '(nessuno)'}

Ultimo scambio:
${exchange}

Rispondi SOLO in JSON con questo schema:
{ "changed": boolean, "memories": string[], "thoughts": string[] }
Se non c'è nulla di nuovo da salvare, rispondi: { "changed": false }`;

  const response = await ai.models.generateContent({
    model: config.geminiModel,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      temperature: 0.3,
    },
  });

  const raw = response.text?.trim();
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as MemoryExtractionResult;
    if (!parsed.changed) {
      return null;
    }
    return {
      memories: Array.isArray(parsed.memories)
        ? parsed.memories.filter((m): m is string => typeof m === 'string')
        : existingMemories,
      thoughts: Array.isArray(parsed.thoughts)
        ? parsed.thoughts.filter((t): t is string => typeof t === 'string')
        : existingThoughts,
    };
  } catch {
    return null;
  }
}

export async function summarizeDailyConversation(
  messages: ChatMessage[]
): Promise<string | null> {
  if (messages.length === 0) return null;

  const transcript = messages
    .map((m) => `${m.role === 'model' ? 'Matteo' : 'Utente/Gruppo'}: ${m.text}`)
    .join('\n');

  const dateLabel = new Date().toLocaleDateString('it-IT', {
    timeZone: 'Europe/Rome',
    day: '2-digit',
    month: '2-digit',
  });

  const prompt = `Sei Matteo. Sintetizza in UN UNICO messaggio breve (2-4 frasi al massimo) le cose principali dette oggi (${dateLabel}) in questa chat, così da poterle ricordare nella tua memoria di base. Includi gli argomenti principali, eventuali decisioni o dettagli importanti sulle persone, in terza/prima persona in modo semplice e naturale.

Conversazione di oggi:
${transcript}`;

  const response = await ai.models.generateContent({
    model: config.geminiModel,
    contents: prompt,
    config: {
      temperature: 0.3,
    },
  });

  const summary = response.text?.trim();
  return summary ? `[${dateLabel}] ${summary}` : null;
}

export type ProactiveStarter =
  | { type: 'message'; text: string }
  | { type: 'poll'; question: string; options: string[] };

export async function generateProactiveStarter(
  recentHeadlines: string[],
  recentBotMessages: string[] = []
): Promise<ProactiveStarter | null> {
  const modePick = Math.floor(Math.random() * 4);
  const headlinesBlock =
    recentHeadlines.length > 0
      ? `\nNotizie italiane recenti disponibili:\n${recentHeadlines.map((h) => `- ${h}`).join('\n')}`
      : '';
  const avoidBlock =
    recentBotMessages.length > 0
      ? `\nMessaggi che hai già mandato di recente (NON ripetere gli stessi argomenti o notizie):\n${recentBotMessages.map((m) => `- ${m}`).join('\n')}`
      : '';

  const modeInstruction =
    modePick === 0 && recentHeadlines.length > 0
      ? 'Scegli UNA delle notizie italiane recenti qui sotto, riassumila in 1-2 frasi semplici e chiedi al gruppo "Che ne pensate?" o "Che dite?".'
      : modePick === 1
        ? 'Chiedi informazioni o pareri su una serie TV, un anime o un personaggio famoso in modo casual e diretto.'
        : modePick === 2
          ? 'Chiedi un parere su un argomento di attualità o vita quotidiana in modo naturale e diretto.'
          : 'Crea un sondaggio breve del tipo "Preferireste..." con 2 o 3 opzioni corte e curiose.';

  const prompt = `Sei Matteo (22 anni), in un gruppo Telegram. Vuoi iniziare tu una conversazione dal nulla come farebbe una persona normale.
Regole:
- Linguaggio semplice, parlato, NIENTE emoji, lettera iniziale maiuscola.
- Non presentarti e non sembrare un bot.
- ${modeInstruction}${headlinesBlock}${avoidBlock}

Rispondi SOLO in JSON con uno di questi due formati:
1) { "type": "message", "text": "..." }
2) { "type": "poll", "question": "Preferireste ...", "options": ["opzione 1", "opzione 2"] }`;

  const response = await ai.models.generateContent({
    model: config.geminiModel,
    contents: prompt,
    config: {
      responseMimeType: 'application/json',
      temperature: 0.9,
    },
  });

  const raw = response.text?.trim();
  if (!raw) return null;

  try {
    const parsed = JSON.parse(raw) as Partial<{
      type: string;
      text: string;
      question: string;
      options: string[];
    }>;
    if (parsed.type === 'poll' && typeof parsed.question === 'string' && Array.isArray(parsed.options)) {
      const options = parsed.options
        .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
        .map((o) => capitalizeFirstLetter(o.trim()))
        .slice(0, 4);
      if (options.length >= 2) {
        return {
          type: 'poll',
          question: capitalizeFirstLetter(parsed.question.trim()),
          options,
        };
      }
    }
    if (typeof parsed.text === 'string' && parsed.text.trim()) {
      return {
        type: 'message',
        text: capitalizeFirstLetter(parsed.text.trim()),
      };
    }
    return null;
  } catch {
    return null;
  }
}
