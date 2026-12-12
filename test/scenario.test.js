// The minimum live scenario from the brief, run end to end through the real bot handlers and the real HTTP API.
// Only Telegram (recorded) and the model (scripted) are replaced. Everything else is the production code path.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createLLM } from '../src/llm.js';
import { runReminders } from '../src/reminders.js';
import { createBot } from '../src/telegram.js';
import * as D from '../src/domain.js';
import { pilot, fakeAPI, fakeLLM, makeBot, msg, tap, NOW, BOT_TOKEN } from './helpers.js';

process.env.DEV_AUTH = '1';
delete process.env.NODE_ENV;
const ADMIN = 'test-admin-token';

let p, api, bot, server, base;
const dev = (tg) => ({ 'x-dev-telegram-id': String(tg) });

async function http(method, path, tg, body, extra = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(tg ? dev(tg) : {}), ...extra },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

before(async () => {
  p = pilot();
  p.db.prepare('UPDATE users SET telegram_id = 1000 WHERE id = ?').run(p.meera);
  ({ bot, api } = makeBot(p.db));
  const app = createApp({ db: p.db, llm: fakeLLM(), api, bot, botToken: BOT_TOKEN, adminToken: ADMIN, now: () => NOW });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${app.address().port}`;
  server = app;
});

after(() => new Promise((r) => server.close(r)));

test('step 1: a student links with an invite code; an unlinked student is told what to do', async () => {
  await bot.handleUpdate(msg(2001, `/start ${p.codes.aarav}`));
  assert.equal(D.userByTelegram(p.db, 2001).id, p.aarav);
  assert.ok(api.to(2001).some((m) => /linked to 8B/.test(m.text)));

  await bot.handleUpdate(msg(2002, 'hi'));
  assert.ok(api.to(2002).some((m) => /invite code/i.test(m.text)));
});

let assignmentId, draftId;

test('step 2: the teacher assigns in natural language; the bot asks for Confirm first', async () => {
  const m = msg(1001, '8B: Exercise 4.2 questions 1 to 8, due tomorrow evening');
  await bot.handleUpdate(m);
  const last = api.to(1001).at(-1);
  assert.match(last.text, /Ready to assign in 8B/);
  assert.match(last.text, /15 Dec/); // tomorrow, school time
  draftId = Number(last.extra.reply_markup.inline_keyboard[0][0].callback_data.split(':')[1]);
  assert.ok(draftId > 0);
  assert.equal(p.db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n, 0, 'nothing created before Confirm');
});

test('step 3: a double tap on Confirm creates exactly one assignment and notifies linked students only', async () => {
  await bot.handleUpdate(tap(1001, `confirm:${draftId}`));
  await bot.handleUpdate(tap(1001, `confirm:${draftId}`));
  assert.equal(p.db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n, 1);
  assignmentId = p.db.prepare('SELECT id FROM assignments').get().id;
  assert.ok(api.to(2001).some((m) => /New work from 8B/.test(m.text)), 'Aarav notified');
  assert.equal(api.to(2002).some((m) => /New work/.test(m.text)), false, 'Priya is not linked yet, so not messaged');
  assert.ok(api.answers.some((a) => a.text === 'Already assigned.'), 'second tap was a no-op');
});

test('step 4: Aarav acknowledges, then reports he is stuck; the other student stays silent', async () => {
  await bot.handleUpdate(tap(2001, `ack:${assignmentId}`));
  await bot.handleUpdate(msg(2001, 'stuck on question 5, not understanding the formula'));
  const r = p.db.prepare('SELECT state, blocked_reason FROM recipients WHERE assignment_id = ? AND student_id = ?').get(assignmentId, p.aarav);
  assert.equal(r.state, 'blocked');
  assert.match(r.blocked_reason, /question 5/);
});

test('step 5: a Telegram retry of the same update is ignored', async () => {
  const before = p.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'blocked'").get().n;
  const retry = msg(2001, 'stuck on question 5, not understanding the formula');
  await bot.handleUpdate(retry);
  await bot.handleUpdate(retry); // same update_id delivered twice
  const after = p.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'blocked'").get().n;
  assert.equal(after - before, 1);
});

test('step 6: the teacher changes the deadline over HTTP; affected students are told', async () => {
  const newDue = new Date(NOW.getTime() + 3 * 24 * 3600_000).toISOString();
  const r = await http('POST', `/api/teacher/assignments/${assignmentId}/correct`, 1001, { dueAt: newDue });
  assert.equal(r.status, 200);
  assert.ok(api.to(2001).some((m) => /Update to "Exercise 4.2"/.test(m.text)));
});

test('step 7: the teacher assignment view shows per-student state with reasons', async () => {
  const r = await http('GET', `/api/teacher/assignments/${assignmentId}`, 1001);
  assert.equal(r.status, 200);
  const aarav = r.json.recipients.find((x) => x.student_id === p.aarav);
  assert.equal(aarav.state, 'blocked');
  assert.match(aarav.blocked_reason, /question 5/);
  const attention = await http('GET', '/api/teacher/attention', 1001);
  assert.ok(attention.json.items.some((i) => i.studentName === 'Aarav Kumar' && i.reasons.some((x) => x.code === 'blocked')));
});

test('step 8: Aarav submits a photo; the teacher gives feedback; the student sees it and the state moves', async () => {
  await bot.handleUpdate(msg(2001, '', { photo: 'photo-file-id-1' }));
  let s = await http('GET', `/api/teacher/assignments/${assignmentId}`, 1001);
  assert.equal(s.json.recipients.find((x) => x.student_id === p.aarav).state, 'submitted');

  const fb = await http('POST', `/api/teacher/assignments/${assignmentId}/feedback`, 1001,
    { studentId: p.aarav, body: 'Question 5: check the sign of the second term.', verdict: 'revise' }, { 'idempotency-key': 'k-1' });
  assert.equal(fb.status, 200);
  assert.ok(api.to(2001).some((m) => /Feedback on "Exercise 4\.2": please revise/.test(m.text)));

  const mine = await http('GET', '/api/student/assignments', 2001);
  assert.equal(mine.json.items[0].state, 'needs_revision');
  assert.equal(mine.json.items[0].feedback[0].body, 'Question 5: check the sign of the second term.');
});

test('step 9: a repeated feedback submission (double tap in the app) is not sent twice', async () => {
  const sentBefore = api.to(2001).filter((m) => /Feedback on/.test(m.text)).length;
  await http('POST', `/api/teacher/assignments/${assignmentId}/feedback`, 1001,
    { studentId: p.aarav, body: 'Question 5: check the sign of the second term.', verdict: 'revise' }, { 'idempotency-key': 'k-1' });
  assert.equal(api.to(2001).filter((m) => /Feedback on/.test(m.text)).length, sentBefore);
});

test('step 10: wrong-context and unauthorised actions are rejected safely', async () => {
  // Kavya teaches 8B only; 8A belongs to Arjun
  const crossClass = await http('GET', `/api/teacher/classes/${p.c8a}`, 1002);
  assert.equal(crossClass.status, 403);

  // Aarav cannot read the teacher view or grade anyone
  const studentAsTeacher = await http('GET', `/api/teacher/assignments/${assignmentId}`, 2001);
  assert.equal(studentAsTeacher.status, 403);

  // Aarav cannot see Priya's (or anyone's) record through the student endpoint: he only gets his own
  const mine = await http('GET', '/api/student/assignments', 2001);
  assert.equal(mine.json.items.length, 1);

  // An unlinked phone gets a clear "not linked" answer, not someone else's data
  const unlinked = await http('GET', '/api/student/assignments', 2002);
  assert.equal(unlinked.status, 403);
  assert.equal(unlinked.json.reason, 'not_linked');

  // No identity at all
  const anon = await fetch(base + '/api/me');
  assert.equal(anon.status, 401);

  // A teacher asks for another class's private activity in the classes endpoint
  const otherTeacher = await http('GET', `/api/teacher/assignments/${assignmentId}`, 1002);
  assert.equal(otherTeacher.status, 200, 'Kavya teaches 8B, so she may see this 8B assignment');
});

test('step 11: a coordinator sees school-level counts only', async () => {
  const r = await http('GET', `/api/coordinator/schools/${p.schoolId}/overview`, 1000);
  assert.equal(r.status, 200);
  assert.ok(r.json.classes.some((c) => c.className === '8B' && c.needsAttention >= 1));
  const teacherTry = await http('GET', `/api/coordinator/schools/${p.schoolId}/overview`, 1001);
  assert.equal(teacherTry.status, 403);
});

test('step 12: the reminder job (manual trigger) is restart-safe and never double-sends', async () => {
  const first = await http('POST', '/api/admin/remind', null, {}, { 'x-admin-token': ADMIN });
  assert.equal(first.status, 200);
  assert.equal(first.json.manual, true);

  // Restart: a fresh bot and app on the same database. Running again must not re-send anything.
  const api2 = fakeAPI();
  const bot2 = createBot({ db: p.db, llm: fakeLLM(), api: api2, miniAppUrl: 'https://example.test/app', now: () => NOW });
  const again = await runReminders(p.db, { llm: fakeLLM(), sendToTelegram: (c, t) => api2.sendMessage(c, t), now: NOW });
  assert.equal(again.sent, 0);
  assert.equal(api2.sent.length, 0);
  assert.ok(bot2);
});

test('step 13: the manual trigger needs the admin token', async () => {
  const r = await http('POST', '/api/admin/remind', null, {}, { 'x-admin-token': 'wrong' });
  assert.equal(r.status, 401);
});

test('step 14: an unclear teacher message is clarified, not guessed (real model client, low confidence)', async () => {
  // The real client path decides low confidence, so use it instead of the fake.
  const lowConfidenceModel = createLLM({
    apiKey: 'test-key',
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({ content: [{ type: 'text', text: JSON.stringify({ intent: 'assign', title: 'Maybe', instructions: 'Some work, unclear', due: { day: 'tomorrow', time: null }, target_names: null, confidence: 0.3 }) }] }),
    }),
  });
  const { bot: b2, api: a2 } = makeBot(p.db, { llm: lowConfidenceModel });
  await b2.handleUpdate(msg(1001, '8B: maybe some work?'));
  assert.match(a2.sent.at(-1).text, /could not tell what to assign/);
  assert.equal(a2.sent.at(-1).extra.reply_markup, undefined, 'no Confirm button for an unclear request');
});

test('step 15: when the model is down, the teacher is told and nothing is created', async () => {
  const { bot: b2, api: a2 } = makeBot(p.db, { llm: fakeLLM({ parse: async () => null }) });
  const before = p.db.prepare('SELECT COUNT(*) AS n FROM drafts').get().n;
  await b2.handleUpdate(msg(1001, '8B: exercise 5'));
  assert.match(a2.sent.at(-1).text, /assistant is unavailable/);
  assert.equal(p.db.prepare('SELECT COUNT(*) AS n FROM drafts').get().n, before);
});

test('step 16: names are matched to exactly one student or the teacher is asked to clarify', async () => {
  const { bot: b2, api: a2 } = makeBot(p.db, { llm: fakeLLM({ parse: () => ({ intent: 'assign', title: 'Extra sheet', instructions: 'page 3', due: { day: 'tomorrow', time: 'evening' }, target_names: ['Aarav'], confidence: 0.95 }) }) });
  await b2.handleUpdate(msg(1001, '8B: extra sheet for Aarav'));
  assert.match(a2.sent.at(-1).text, /Aarav Kumar/);
  assert.ok(a2.sent.at(-1).extra.reply_markup, 'a single unambiguous match gets a Confirm button');

  const { bot: b3, api: a3 } = makeBot(p.db, { llm: fakeLLM({ parse: () => ({ intent: 'assign', title: 'x', instructions: 'y', due: { day: 'tomorrow', time: null }, target_names: ['Sana'], confidence: 0.95 }) }) });
  await b3.handleUpdate(msg(1001, '8B: for Sana'));
  assert.match(a3.sent.at(-1).text, /could not match "Sana"/, 'Sana is in 8A, not 8B');
});
