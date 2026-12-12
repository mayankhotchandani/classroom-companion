// Telegram webhook: only requests with the secret token reach the bot.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { fakeAPI, fakeLLM, pilot, NOW, BOT_TOKEN } from './helpers.js';

const SECRET = 'a-long-random-secret-value';
let server, base, received;

before(async () => {
  const p = pilot();
  const api = fakeAPI();
  received = [];
  const bot = { handleUpdate: async (u) => { received.push(u); } };
  const app = createApp({ db: p.db, llm: fakeLLM(), api, bot, botToken: BOT_TOKEN, webhookSecret: SECRET, adminToken: 'x', now: () => NOW });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  server = app;
  base = `http://127.0.0.1:${app.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

const update = { update_id: 555, message: { message_id: 1, chat: { id: 9 }, from: { id: 9 }, text: 'hi' } };

test('a webhook call without the secret token is rejected and never reaches the bot', async () => {
  const res = await fetch(`${base}/telegram/webhook`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(update) });
  assert.equal(res.status, 401);
  assert.equal(received.length, 0);
});

test('a wrong secret token is rejected', async () => {
  const res = await fetch(`${base}/telegram/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'nope' }, body: JSON.stringify(update) });
  assert.equal(res.status, 401);
});

test('a call with the correct secret token is passed to the bot', async () => {
  const res = await fetch(`${base}/telegram/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': SECRET }, body: JSON.stringify(update) });
  assert.equal(res.status, 200);
  assert.equal(received.length, 1);
  assert.equal(received[0].update_id, 555);
});
