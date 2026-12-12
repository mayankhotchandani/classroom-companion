import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveDue, inQuietHours, localParts } from '../src/time.js';

const TZ = 'Asia/Kolkata';
// Monday 2026-12-14 10:00 IST
const NOW = new Date('2026-12-14T04:30:00Z');
const ist = (d) => d.toLocaleString('en-GB', { timeZone: TZ, hour12: false, dateStyle: 'medium', timeStyle: 'short' });

test('"tomorrow evening" resolves to tomorrow 19:00 school time', () => {
  const r = resolveDue({ day: 'tomorrow', time: 'evening' }, NOW, TZ);
  assert.equal(ist(r.dueAt), '15 Dec 2026, 19:00');
});

test('"next friday" from a Monday is the Friday of the following week after the next one', () => {
  // "friday" alone = Fri 18 Dec; "next friday" = Fri 25 Dec (skips the coming Friday)
  const plain = resolveDue({ day: 'weekday:fri', time: null }, NOW, TZ);
  const next = resolveDue({ day: 'next_weekday:fri', time: null }, NOW, TZ);
  assert.equal(ist(plain.dueAt), '18 Dec 2026, 23:59');
  assert.equal(ist(next.dueAt), '25 Dec 2026, 23:59');
});

test('explicit HH:MM time is used as given', () => {
  const r = resolveDue({ day: 'in_days:2', time: '08:15' }, NOW, TZ);
  assert.equal(ist(r.dueAt), '16 Dec 2026, 08:15');
});

test('a deadline earlier than now is rejected, not silently moved', () => {
  const r = resolveDue({ day: 'today', time: 'morning' }, NOW, TZ); // today 09:00 already passed
  assert.equal(r.error, 'due_in_past');
});

test('unknown day words and bad times are rejected', () => {
  assert.equal(resolveDue({ day: 'whenever', time: null }, NOW, TZ).error, 'unknown_day');
  assert.equal(resolveDue({ day: 'tomorrow', time: '25:99' }, NOW, TZ).error, 'bad_time');
  assert.equal(resolveDue({ day: 'in_days:999', time: null }, NOW, TZ).error, 'bad_offset');
});

test('quiet hours: 21:00 to 07:00 school time suppresses messages', () => {
  assert.equal(inQuietHours(new Date('2026-12-14T15:30:00Z'), TZ), true);  // 21:00 IST
  assert.equal(inQuietHours(new Date('2026-12-14T01:29:00Z'), TZ), true);  // 06:59 IST is still quiet
  assert.equal(inQuietHours(new Date('2026-12-14T01:30:00Z'), TZ), false); // 07:00 IST
  assert.equal(inQuietHours(NOW, TZ), false);                              // 10:00 IST
});

test('localParts reports the school-local date, not UTC', () => {
  const p = localParts(new Date('2026-12-14T20:00:00Z'), TZ); // 01:30 IST on the 15th
  assert.equal(p.d, 15);
  assert.equal(p.hh, 1);
});
