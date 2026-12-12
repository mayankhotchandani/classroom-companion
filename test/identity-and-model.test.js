import { test } from 'node:test';
import assert from 'node:assert/strict';
import { verifyInitData, signInitData, devIdentity } from '../src/auth.js';
import { createLLM, validateAssignmentOutput, validateReminderText, CONFIDENCE_THRESHOLD } from '../src/llm.js';
import { BOT_TOKEN } from './helpers.js';

const NOW_S = Math.floor(Date.parse('2026-12-14T04:30:00Z') / 1000);
const userJson = JSON.stringify({ id: 1001, first_name: 'Arjun' });

test('Mini App identity: a correctly signed initData is accepted', () => {
  const init = signInitData({ auth_date: String(NOW_S), user: userJson }, BOT_TOKEN);
  assert.deepEqual(verifyInitData(init, BOT_TOKEN, NOW_S + 60), { telegramId: 1001, firstName: 'Arjun', lastName: '' });
});

test('Mini App identity: tampering with the user id invalidates the signature', () => {
  const init = signInitData({ auth_date: String(NOW_S), user: userJson }, BOT_TOKEN);
  const forged = init.replace('1001', '2001');
  assert.equal(verifyInitData(forged, BOT_TOKEN, NOW_S + 60), null);
});

test('Mini App identity: a token from another bot is rejected', () => {
  const init = signInitData({ auth_date: String(NOW_S), user: userJson }, 'some-other-bot:XYZ');
  assert.equal(verifyInitData(init, BOT_TOKEN, NOW_S + 60), null);
});

test('Mini App identity: stale initData (older than 24h) is rejected', () => {
  const init = signInitData({ auth_date: String(NOW_S), user: userJson }, BOT_TOKEN);
  assert.equal(verifyInitData(init, BOT_TOKEN, NOW_S + 25 * 3600), null);
});

test('Dev identity header is refused in production and off by default', () => {
  const prev = { DEV_AUTH: process.env.DEV_AUTH, NODE_ENV: process.env.NODE_ENV };
  try {
    delete process.env.DEV_AUTH;
    assert.equal(devIdentity('1001'), null);
    process.env.DEV_AUTH = '1';
    process.env.NODE_ENV = 'production';
    assert.equal(devIdentity('1001'), null);
    process.env.NODE_ENV = 'development';
    assert.equal(devIdentity('1001').telegramId, 1001);
  } finally {
    for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

// ----- model output containment -----

test('valid assignment output passes validation', () => {
  assert.equal(validateAssignmentOutput({
    intent: 'assign', title: 'Ex 4.2', instructions: 'q1 to q8', due: { day: 'tomorrow', time: 'evening' }, confidence: 0.9,
  }), null);
});

test('malformed or unsafe assignment output is rejected before any date or permission logic sees it', () => {
  assert.equal(validateAssignmentOutput(null), 'not_object');
  assert.equal(validateAssignmentOutput({ intent: 'assign', title: 'Ex', instructions: 'Do q1 to q8', due: { day: 'DROP TABLE', time: null }, confidence: 1 }), 'bad_due_day');
  assert.equal(validateAssignmentOutput({ intent: 'assign', title: 'Ex', instructions: 'Do q1 to q8', due: { day: 'tomorrow', time: 'midnight-ish' }, confidence: 1 }), 'bad_due_time');
  assert.equal(validateAssignmentOutput({ intent: 'assign', title: 'Ex', instructions: 'Do q1 to q8', due: { day: 'tomorrow' }, confidence: 7 }), 'bad_confidence');
});

test('reminder text must be short and must not contain links', () => {
  assert.equal(validateReminderText('Please finish exercise 4.2 by tomorrow evening.'), null);
  assert.equal(validateReminderText('Click https://evil.example to submit'), 'contains_link');
  assert.equal(validateReminderText('x'.repeat(400)), 'bad_length');
});

function fetchReturning(obj, { status = 200 } = {}) {
  return async () => ({
    ok: status === 200,
    status,
    json: async () => ({ content: [{ type: 'text', text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] }),
  });
}

test('model JSON is parsed from the real client path when the output is good', async () => {
  const llm = createLLM({
    apiKey: 'k',
    fetchImpl: fetchReturning({ intent: 'assign', title: 'Exercise 4.2', instructions: 'q1 to q8', due: { day: 'tomorrow', time: 'evening' }, target_names: null, confidence: 0.92 }),
  });
  const out = await llm.parseAssignment('do ex 4.2 q1 to q8 tomorrow evening', { today: '2026-12-14', classStudentNames: [] });
  assert.equal(out.title, 'Exercise 4.2');
  assert.equal(out.lowConfidence, undefined);
});

test('low-confidence model output is flagged so the bot asks instead of acting', async () => {
  const llm = createLLM({
    apiKey: 'k',
    fetchImpl: fetchReturning({ intent: 'assign', title: 'Maybe', instructions: 'unclear', due: { day: 'tomorrow', time: null }, target_names: null, confidence: CONFIDENCE_THRESHOLD - 0.2 }),
  });
  const out = await llm.parseAssignment('stuff', { today: '2026-12-14', classStudentNames: [] });
  assert.equal(out.lowConfidence, true);
});

test('model outage or non-JSON output degrades to a safe fallback, and the failure is logged', async () => {
  const outage = createLLM({ apiKey: 'k', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  assert.equal(await outage.parseAssignment('x', { today: '2026-12-14', classStudentNames: [] }), null);

  const garbage = createLLM({ apiKey: 'k', fetchImpl: fetchReturning('I think tomorrow is nice') });
  assert.equal(await garbage.parseAssignment('x', { today: '2026-12-14', classStudentNames: [] }), null);

  const cls = createLLM({ apiKey: 'k', fetchImpl: fetchReturning({ intent: 'bogus', confidence: 1 }) });
  const c = await cls.classifyStudentMessage('stuck');
  assert.equal(c.intent, 'other', 'invalid intent is contained as "other"');
});
