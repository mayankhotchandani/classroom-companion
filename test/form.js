// Form fallback: a teacher can create an assignment without the model, under the same rules as the bot.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { pilot, fakeAPI, fakeLLM, NOW, BOT_TOKEN } from './helpers.js';

process.env.DEV_AUTH = '1';

let p, server, base, notified;
before(async () => {
  p = pilot();
  p.db.prepare('UPDATE users SET telegram_id = 1002 WHERE id = ?').run(p.kavya);
  notified = [];
  const bot = { notifyAssignment: async (id) => { notified.push(id); return 2; }, notifyUpdate: async () => {}, sendFeedback: async () => {}, handleUpdate: async () => {} };
  const app = createApp({ db: p.db, llm: fakeLLM(), api: fakeAPI(), bot, botToken: BOT_TOKEN, adminToken: 'x', now: () => NOW });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  server = app;
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

const post = (tg, path, body) => fetch(base + path, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-dev-telegram-id': String(tg) }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, json: await r.json() }));

const due = new Date(NOW.getTime() + 24 * 3600_000).toISOString();

test('a teacher of the class can create an assignment through the form', async () => {
  const r = await post(1001, `/api/teacher/classes/${p.c8b}/assignments`, { title: 'Exercise 4.2', instructions: 'Q1 to Q8', dueAt: due });
  assert.equal(r.status, 200);
  assert.equal(r.json.recipients, 2);
  assert.equal(notified.length, 1);
});

test('a teacher of another class is refused, and nothing is created', async () => {
  const before = p.db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n;
  const r = await post(1002, `/api/teacher/classes/${p.c8a}/assignments`, { title: 'x', instructions: 'y', dueAt: due });
  assert.equal(r.status, 403);
  assert.equal(p.db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n, before);
});

test('a due date in the past is rejected', async () => {
  const r = await post(1001, `/api/teacher/classes/${p.c8b}/assignments`, { title: 'x', instructions: 'y', dueAt: '2020-01-01T00:00:00Z' });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'due_in_past');
});

test('empty fields are rejected', async () => {
  const r = await post(1001, `/api/teacher/classes/${p.c8b}/assignments`, { title: '', instructions: 'y', dueAt: due });
  assert.equal(r.status, 400);
});
