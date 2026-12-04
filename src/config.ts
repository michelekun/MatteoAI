import 'dotenv/config';
import path from 'node:path';

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Variabile d'ambiente mancante: ${name}. Controlla il file .env.`);
  }
  return value;
}

const credentialsEnv = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();

export const config = {
  telegramBotToken: requireEnv('TELEGRAM_BOT_TOKEN'),
  geminiApiKey: requireEnv('GEMINI_API_KEY'),
  geminiModel: process.env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite',
  firebaseServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT?.trim(),
  firebaseCredentialsPath: credentialsEnv
    ? path.resolve(process.cwd(), credentialsEnv)
    : undefined,
  isVercel: process.env.VERCEL === '1',
  historyLimit: 20,
  maxMemories: 40,
};
