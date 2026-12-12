// Lifecycle, duplicates and corrections. These are the places where real pilots break.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/domain.js';
import { pilot, NOW } from './helpers.js';

const DUE = new Date(NOW.getTime() + 2 * 24 * 3600_000);

function linkedPilot() {
  const p = pilot();
  p.db.prepare('UPDATE users SET telegram_id = 2001 WHERE id = ?').run(p.aarav);
  p.db.prepare('UPDATE users SET telegram_id = 2002 WHERE id = ?').run(p.priya);
  return p;
}

test('student state moves forward: assigned -> acknowledged -> in_progress -> blocked -> submitted -> completed', () => {
  const p = linkedPilot();
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE }, NOW);
  const act = (kind, extra = {}) => D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind, ...extra }, NOW);

  assert.equal(act('ack').state, 'acknowledged');
  assert.equal(act('progress').state, 'in_progress');
  assert.equal(act('blocked', { body: 'no phone space' }).state, 'blocked');
  assert.equal(act('progress').state, 'in_progress');
  assert.equal(act('submission', { fileRef: 'photo-1' }).state, 'submitted');
  D.sendFeedback(p.db, p.arjun, assignmentId, p.aarav, { body: 'Revise q5', verdict: 'revise' }, NOW);
  assert.equal(D.studentAssignments(p.db, p.aarav)[0].state, 'needs_revision');
  assert.equal(act('submission', { fileRef: 'photo-2' }).state, 'submitted'); // resubmission allowed
  D.sendFeedback(p.db, p.arjun, assignmentId, p.aarav, { body: 'Great', verdict: 'complete' }, NOW);
  assert.equal(D.studentAssignments(p.db, p.aarav)[0].state, 'completed');
  // Once completed, a late "stuck" must not reopen it
  assert.equal(act('blocked', { body: 'late' }).state, 'completed');
});

test('a repeated Telegram update (same idempotency key) is a no-op, not a second event', () => {
  const p = linkedPilot();
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE }, NOW);
  const first = D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'submission', fileRef: 'f', idempotencyKey: 'tg:42' }, NOW);
  const again = D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'submission', fileRef: 'f', idempotencyKey: 'tg:42' }, NOW);
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  const n = p.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'submission'").get().n;
  assert.equal(n, 1);
});

test('a double tap on Confirm creates one assignment, not two', () => {
  const p = linkedPilot();
  const draft = D.createDraft(p.db, p.arjun, p.c8b, {
    title: 'Ex', instructions: 'y', dueAt: DUE.toISOString(), targetStudentIds: null,
  }, NOW);
  const a = D.confirmDraft(p.db, p.arjun, draft, NOW);
  const b = D.confirmDraft(p.db, p.arjun, draft, NOW);
  assert.equal(a.duplicate, false);
  assert.equal(b.duplicate, true);
  assert.equal(b.assignmentId, a.assignmentId);
  assert.equal(p.db.prepare('SELECT COUNT(*) AS n FROM assignments').get().n, 1);
});

test('a cancelled draft cannot be confirmed later', () => {
  const p = linkedPilot();
  const draft = D.createDraft(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE.toISOString() }, NOW);
  D.cancelDraft(p.db, p.arjun, draft);
  assert.throws(() => D.confirmDraft(p.db, p.arjun, draft, NOW), (e) => e.code === 'draft_cancelled');
});

test('a correction (new deadline) is recorded for every affected student, and cancelled work stops accepting actions', () => {
  const p = linkedPilot();
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE }, NOW);
  const newDue = new Date(DUE.getTime() + 24 * 3600_000);
  const out = D.correctAssignment(p.db, p.arjun, assignmentId, { dueAt: newDue }, NOW);
  assert.equal(out.notifyStudentIds.length, 2);
  assert.match(out.changes[0], /^due /);
  const corr = p.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'correction'").get().n;
  assert.equal(corr, 2);

  D.cancelAssignment(p.db, p.arjun, assignmentId, NOW);
  assert.throws(() => D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'ack' }, NOW), (e) => e.code === 'cancelled');
});

test('feedback needs something to respond to', () => {
  const p = linkedPilot();
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE }, NOW);
  assert.throws(() => D.sendFeedback(p.db, p.arjun, assignmentId, p.aarav, { body: 'Hi', verdict: 'complete' }, NOW),
    (e) => e.code === 'nothing_submitted');
});

test('attention list: blocked and overdue are flagged with reasons, a silent student is flagged after 48h', () => {
  const p = linkedPilot();
  const created = new Date(NOW.getTime() - 3 * 24 * 3600_000);
  const soon = new Date(NOW.getTime() + 3600_000);
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: soon }, created);
  D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'blocked', body: 'question 5' }, NOW);

  const items = D.attentionItems(p.db, p.arjun, NOW);
  const aarav = items.find((i) => i.studentId === p.aarav);
  const priya = items.find((i) => i.studentId === p.priya);
  assert.equal(aarav.reasons[0].code, 'blocked');
  assert.equal(aarav.reasons[0].detail, 'question 5');
  assert.equal(priya.reasons.some((r) => r.code === 'silent'), true);
  // Blocked students are not also marked silent (they are already talking to us)
  assert.equal(aarav.reasons.some((r) => r.code === 'silent'), false);
});

test('overdue work is flagged once the deadline passes', () => {
  const p = linkedPilot();
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE }, NOW);
  const later = new Date(DUE.getTime() + 3600_000);
  const items = D.attentionItems(p.db, p.arjun, later);
  assert.ok(items.every((i) => i.reasons.some((r) => r.code === 'overdue' || r.code === 'silent')));
  assert.ok(items.some((i) => i.reasons.some((r) => r.code === 'overdue')));
  assert.equal(assignmentId > 0, true);
});
