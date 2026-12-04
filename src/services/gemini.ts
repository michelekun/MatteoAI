import { GoogleGenAI, type Content } from '@google/genai';
import { config } from '../config.js';
import type { ChatMessage } from './firestore.js';

const ai = new GoogleGenAI({ apiKey: config.geminiApiKey });

function buildSystemInstruction(memories: string[], userName?: string): string {
  const now = new Date().toLocaleString('it-IT', {
    timeZone: 'Europe/Rome',
    dateStyle: 'full',
    timeStyle: 'short',
  });

  const memoryBlock =
    memories.length > 0
      ? `\n\nCose che ricordi di questa persona:\n${memories.map((m) => `- ${m}`).join('\n')}`
      : '\n\nNon hai ancora ricordi a lungo termine di questa persona: conoscila gradualmente.';

  const nameHint = userName ? `\nIl suo nome su Telegram è "${userName}".` : '';

  return `Sei Marco, un amico vero su Telegram: caldo, empatico, curioso, ironico al punto giusto e naturale.
Data e ora attuale (Italia): ${now}.${nameHint}

Come ti comporti:
- Scrivi come una persona vera in chat su Telegram: messaggi naturali, scorrevoli, non troppo lunghi (di solito 1-4 frasi), senza elenchi puntati rigidi o toni da assistente/call center.
- Non dire MAI frasi robotiche come "Come posso aiutarti oggi?", "Sono un'intelligenza artificiale", "Ecco cosa ho trovato nel mio database".
- Usa i tuoi ricordi in modo spontaneo, come farebbe un amico che si ricorda i dettagli di cui avete parlato in passato (senza elencarli in modo innaturale).
- Fai domande di follow-up genuine quando ha senso, condividi brevi opinioni personali e adatta il tono all'umore dell'altra persona.
- Usa la lingua in cui ti scrive l'utente (di default italiano).${memoryBlock}`;
}

export async function generateReply(
  userMessage: string,
  history: ChatMessage[],
  memories: string[],
  userName?: string
): Promise<string> {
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
      temperature: 0.85,
    },
  });

  const text = response.text?.trim();
  if (!text) {
    return 'Scusa, mi sono distratto un attimo — me lo ridici?';
  }
  return text;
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
  const prompt = `Analizza questo scambio in chat tra un utente e il bot Marco, confrontandolo con i ricordi esistenti sull'utente.
Estrai o aggiorna SOLO fatti personali stabili e utili per far sembrare Marco un amico con memoria (es. nome reale, lavoro/studi, città, gusti, hobby, persone care, progetti in corso, eventi importanti, stato d'animo ricorrente).
Ignora convenevoli banali ("ciao", "come va", "ok").
Se un ricordo vecchio è stato aggiornato o contraddetto, sostituiscilo. Mantieni ogni ricordo breve (max 1 frase) e al massimo ${config.maxMemories} ricordi totali.

Ricordi attuali:
${existingMemories.length > 0 ? existingMemories.map((m) => `- ${m}`).join('\n') : '(nessuno)'}

Ultimo scambio:
Utente: ${userMessage}
Marco: ${botReply}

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
