// Shared fixtures for tests: an in-memory database seeded like the pilot, a recording fake Telegram API,
// and a scripted fake model. Nothing here touches the network.
import { openDatabase } from '../src/db.js';
import * as D from '../src/domain.js';
import { createBot } from '../src/telegram.js';
import { templateReminder } from '../src/llm.js';

// Monday 10:00 Asia/Kolkata (04:30 UTC). Tests that need quiet hours pass their own time.
export const NOW = new Date('2026-12-14T04:30:00Z');
export const BOT_TOKEN = 'test-bot-token:ABC';

export function fakeAPI() {
  const sent = [];
  const answers = [];
  return {
    sent,
    answers,
    async sendMessage(chatId, text, extra = {}) {
      sent.push({ chatId, text, extra });
      return { message_id: sent.length };
    },
    async answerCallback(id, text = '') {
      answers.push({ id, text });
    },
    to(chatId) {
      return sent.filter((m) => m.chatId === chatId);
    },
  };
}

export function fakeLLM(script = {}) {
  return {
    enabled: true,
    async parseAssignment(text, ctx) {
      if (script.parse) return script.parse(text, ctx);
      return {
        intent: 'assign', title: 'Exercise 4.2', instructions: 'Questions 1 to 8',
        due: { day: 'tomorrow', time: 'evening' }, target_names: null, confidence: 0.95,
      };
    },
    async classifyStudentMessage(text) {
      if (script.classify) return script.classify(text);
      return { intent: 'other', confidence: 0.9, blocked_reason: null };
    },
    async composeReminder({ kind, assignmentTitle, studentFirstName }) {
      return templateReminder(kind, assignmentTitle, 'soon').replace('Reminder', `Reminder for ${studentFirstName}`);
    },
    async summarizeAttention() { return null; },
  };
}

// Builds the pilot school directly with the domain layer (same data as scripts/seed.js, but in memory).
export function pilot() {
  const db = openDatabase(':memory:');
  const schoolId = D.createSchool(db, 'Greenfield Public School', 'Asia/Kolkata');
  const meera = D.createUser(db, 'Meera Iyer');
  D.grantCoordinator(db, null, schoolId, meera);
  const c8a = D.createClass(db, meera, schoolId, '8A');
  const c8b = D.createClass(db, meera, schoolId, '8B');

  const arjun = D.createUser(db, 'Arjun Rao', 1001);
  const kavya = D.createUser(db, 'Kavya Menon', 1002);
  const aarav = D.createUser(db, 'Aarav Kumar', null);
  const priya = D.createUser(db, 'Priya Nair', null);
  const sana = D.createUser(db, 'Sana Qureshi', null);
  const mem = (u, c, r) => db.prepare('INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, ?)').run(u, c, r);
  mem(arjun, c8b, 'teacher'); mem(kavya, c8b, 'teacher'); mem(arjun, c8a, 'teacher');
  mem(aarav, c8b, 'student'); mem(priya, c8b, 'student'); mem(sana, c8a, 'student');

  const codes = {
    aarav: D.createInvite(db, arjun, c8b, 'student', { now: NOW, targetUserId: aarav }).code,
    priya: D.createInvite(db, arjun, c8b, 'student', { now: NOW, targetUserId: priya }).code,
    sana: D.createInvite(db, arjun, c8a, 'student', { now: NOW, targetUserId: sana }).code,
  };
  return { db, schoolId, meera, c8a, c8b, arjun, kavya, aarav, priya, sana, codes };
}

export function makeBot(db, { api = fakeAPI(), llm = fakeLLM(), now = () => NOW } = {}) {
  const bot = createBot({ db, llm, api, miniAppUrl: 'https://example.test/app', now });
  return { bot, api, llm };
}

let updateSeq = 1000;
export function msg(fromTg, text, { chatId = fromTg, photo = null } = {}) {
  const update_id = ++updateSeq;
  const message = { message_id: update_id, chat: { id: chatId }, from: { id: fromTg, first_name: 'T' }, text };
  if (photo) message.photo = [{ file_id: photo }];
  return { update_id, message };
}

export function tap(fromTg, data, { chatId = fromTg } = {}) {
  const update_id = ++updateSeq;
  return {
    update_id,
    callback_query: { id: `cb${update_id}`, from: { id: fromTg, first_name: 'T' }, data, message: { chat: { id: chatId } } },
  };
}
