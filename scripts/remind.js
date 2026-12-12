// Manual trigger for the reminder job (for the demo, or after an outage).
//   npm run remind            -> same rules as the scheduled job (respects quiet hours)
//   npm run remind -- --now   -> demo override of quiet hours (logged as manual)
import { openDatabase } from '../src/db.js';
import { createLLM } from '../src/llm.js';
import { BotAPI } from '../src/telegram.js';
import { runReminders } from '../src/reminders.js';

const db = openDatabase();
const llm = createLLM();
const token = process.env.BOT_TOKEN;
if (!token) {
  console.error('BOT_TOKEN is not set. Reminders need Telegram to deliver messages.');
  process.exit(1);
}
const api = new BotAPI(token);
const manual = process.argv.includes('--now');
const result = await runReminders(db, {
  llm, manual,
  sendToTelegram: (chatId, text) => api.sendMessage(chatId, text),
});
console.log(JSON.stringify(result, null, 2));
db.close();
