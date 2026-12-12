import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/domain.js';
import { runReminders } from '../src/reminders.js';
import { createLLM } from '../src/llm.js';
import { pilot, fakeLLM, NOW } from './helpers.js';

const DAY = 24 * 3600_000;

function setup() {
  const p = pilot();
  p.db.prepare('UPDATE users SET telegram_id = 2001 WHERE id = ?').run(p.aarav); // linked
  // Priya stays unlinked, Arjun (teacher) is linked
  const created = new Date(NOW.getTime() - 2 * DAY); // old enough for "not acknowledged"
  const due = new Date(NOW.getTime() + 20 * 3600_000); // due within 24h
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Exercise 4.2', instructions: 'q1-q8', dueAt: due }, created);
  return { ...p, assignmentId };
}

function sender() {
  const sent = [];
  return { sent, fn: async (chatId, text) => { sent.push({ chatId, text }); } };
}

test('blocked student gets no nagging; the teacher gets a blocked alert', async () => {
  const p = setup();
  D.recordStudentAction(p.db, { telegramId: 2001, assignmentId: p.assignmentId, kind: 'blocked', body: 'no phone space' }, NOW);
  const s = sender();
  await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: s.fn, now: NOW });
  const toAarav = s.sent.filter((m) => m.chatId === 2001);
  assert.equal(toAarav.length, 0, 'blocked student is not reminded');
  const toTeacher = s.sent.filter((m) => m.chatId === 1001);
  assert.ok(toTeacher.some((m) => /blocked/.test(m.text) && /Aarav/.test(m.text)));
});

test('silent-but-linked student gets a due-soon reminder; unlinked student produces a teacher alert, not a message', async () => {
  const p = setup();
  const s = sender();
  await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: s.fn, now: NOW });
  assert.ok(s.sent.some((m) => m.chatId === 2001 && /Exercise 4\.2/.test(m.text)), 'linked student reminded');
  assert.ok(s.sent.some((m) => m.chatId === 1001 && /not linked Telegram/.test(m.text) && /Priya/.test(m.text)), 'teacher told about unlinked student');
  assert.equal(s.sent.some((m) => m.chatId === null), false);
});

test('re-running the job (or restarting the process) never sends the same reminder twice', async () => {
  const p = setup();
  const first = sender();
  await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: first.fn, now: NOW });
  const again = sender();
  // simulate a restart: same database file, new process state, job runs again a few minutes later
  const r2 = await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: again.fn, now: new Date(NOW.getTime() + 15 * 60_000) });
  assert.equal(again.sent.length, 0, 'nothing re-sent');
  assert.equal(r2.sent, 0);
  const rows = p.db.prepare('SELECT COUNT(*) AS n FROM reminders').get().n;
  assert.ok(rows > 0, 'claims were recorded for the first run');
});

test('quiet hours (21:00-07:00 IST) suppress all messages, including teacher alerts', async () => {
  const p = setup();
  const s = sender();
  const night = new Date('2026-12-14T17:00:00Z'); // 22:30 IST
  const r = await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: s.fn, now: night });
  assert.equal(r.quietHours, true);
  assert.equal(s.sent.length, 0);
});

test('a manual demo run can override quiet hours, and says so in the result', async () => {
  const p = setup();
  const s = sender();
  const night = new Date('2026-12-14T17:00:00Z');
  const r = await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: s.fn, now: night, manual: true });
  assert.equal(r.manual, true);
  assert.ok(s.sent.length > 0);
});

test('a failed Telegram delivery releases the claim so the next run retries (nothing lost, nothing doubled)', async () => {
  const p = setup();
  let fail = true;
  const flaky = async (chatId, text) => {
    if (chatId === 2001 && fail) throw new Error('telegram down');
  };
  await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: flaky, now: NOW });
  fail = false;
  const s = sender();
  await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: s.fn, now: NOW });
  assert.ok(s.sent.some((m) => m.chatId === 2001), 'retried successfully on the next run');
});

test('reminder wording falls back to a template when the model is unavailable', async () => {
  const p = setup();
  // Real client with no API key: it must not call the network and must fall back to the template.
  const llm = createLLM({ apiKey: '', fetchImpl: async () => { throw new Error('should not be called'); } });
  const s = sender();
  await runReminders(p.db, { llm, sendToTelegram: s.fn, now: NOW });
  const msg = s.sent.find((m) => m.chatId === 2001);
  assert.ok(msg && msg.text.includes('Exercise 4.2'));
});
