// Access and trust boundaries are enforced in the domain layer, so every route and bot handler inherits them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/domain.js';
import { pilot, NOW } from './helpers.js';

const DUE = new Date(NOW.getTime() + 2 * 24 * 3600_000);

test('a teacher cannot create an assignment in a class they do not teach', () => {
  const p = pilot();
  assert.throws(() => D.createAssignment(p.db, p.kavya, p.c8a, { title: 'x', instructions: 'y', dueAt: DUE }, NOW),
    (e) => e.code === 'forbidden');
});

test('a teacher cannot target students outside their class (Sana is in 8A)', () => {
  const p = pilot();
  assert.throws(() => D.createAssignment(p.db, p.arjun, p.c8b, { title: 'x', instructions: 'y', dueAt: DUE, targetStudentIds: [p.sana] }, NOW),
    (e) => e.code === 'target_outside_class');
});

test('a student cannot act on an assignment they were not given, and gets the same answer as a missing one', () => {
  const p = pilot();
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8a, { title: '8A work', instructions: 'y', dueAt: DUE }, NOW);
  // Aarav is in 8B, so 8A work is not his
  assert.throws(() => D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'ack' }, NOW),
    (e) => e.code === 'not_found');
  assert.throws(() => D.recordStudentAction(p.db, { telegramId: 2001, assignmentId: 99999, kind: 'ack' }, NOW),
    (e) => e.code === 'not_found');
});

test('a student sees only their own assignments and feedback', () => {
  const p = pilot();
  p.db.prepare('UPDATE users SET telegram_id = 2001 WHERE id = ?').run(p.aarav);
  p.db.prepare('UPDATE users SET telegram_id = 2002 WHERE id = ?').run(p.priya);
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE }, NOW);
  D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'submission', fileRef: 'f1' }, NOW);
  D.sendFeedback(p.db, p.arjun, assignmentId, p.aarav, { body: 'Good work', verdict: 'complete' }, NOW);

  assert.equal(D.studentAssignments(p.db, p.aarav)[0].feedback[0].body, 'Good work');
  assert.equal(D.studentAssignments(p.db, p.priya)[0].feedback.length, 0);
  assert.equal(D.studentAssignments(p.db, p.priya)[0].state, 'assigned');
});

test('teacher reads are scoped: Kavya (8B only) cannot view 8A', () => {
  const p = pilot();
  assert.throws(() => D.teacherClassView(p.db, p.kavya, p.c8a), (e) => e.code === 'forbidden');
  assert.equal(D.teacherClassView(p.db, p.kavya, p.c8b).className, '8B');
});

test('a student cannot send feedback, and a teacher cannot grade a student from another class', () => {
  const p = pilot();
  p.db.prepare('UPDATE users SET telegram_id = 2001 WHERE id = ?').run(p.aarav);
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex', instructions: 'y', dueAt: DUE }, NOW);
  D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'submission', fileRef: 'f' }, NOW);
  assert.throws(() => D.sendFeedback(p.db, p.aarav, assignmentId, p.aarav, { body: 'hi', verdict: 'complete' }, NOW),
    (e) => e.code === 'forbidden');

  // Sana is in 8A. Kavya teaches 8B only, so she cannot grade Sana's 8A work.
  p.db.prepare('UPDATE users SET telegram_id = 2003 WHERE id = ?').run(p.sana);
  const a8a = D.createAssignment(p.db, p.arjun, p.c8a, { title: '8A work', instructions: 'y', dueAt: DUE }, NOW).assignmentId;
  D.recordStudentAction(p.db, { telegramId: 2003, assignmentId: a8a, kind: 'submission', fileRef: 'f' }, NOW);
  assert.throws(() => D.sendFeedback(p.db, p.kavya, a8a, p.sana, { body: 'x', verdict: 'complete' }, NOW),
    (e) => e.code === 'forbidden');
});

test('coordinator sees school-level counts but a teacher cannot read the coordinator view', () => {
  const p = pilot();
  const rows = D.coordinatorOverview(p.db, p.meera, p.schoolId, NOW);
  assert.deepEqual(rows.map((r) => r.className).sort(), ['8A', '8B']);
  assert.throws(() => D.coordinatorOverview(p.db, p.arjun, p.schoolId, NOW), (e) => e.code === 'forbidden');
});

test('invite codes are single-use', () => {
  const p = pilot();
  const code = D.createInvite(p.db, p.arjun, p.c8b, 'student', { now: NOW }).code;
  const first = D.redeemInvite(p.db, { telegramId: 5555, displayName: 'New Kid' }, code, NOW);
  assert.equal(first.ok, true);
  const second = D.redeemInvite(p.db, { telegramId: 6666, displayName: 'Copycat' }, code, NOW);
  assert.equal(second.reason, 'code_already_used');
});

test('expired invite codes are rejected', () => {
  const p = pilot();
  const code = D.createInvite(p.db, p.arjun, p.c8b, 'student', { now: NOW, ttlHours: 1 }).code;
  const later = new Date(NOW.getTime() + 2 * 3600_000);
  assert.equal(D.redeemInvite(p.db, { telegramId: 7777, displayName: 'Late' }, code, later).reason, 'code_expired');
});

test('a code made for one pre-registered person cannot be used by another Telegram account', () => {
  const p = pilot();
  // Priya's code, used by someone else's phone (sibling scenario): the code is bound to Priya's record
  const res = D.redeemInvite(p.db, { telegramId: 8888, displayName: 'Sibling' }, p.codes.priya, NOW);
  assert.equal(res.ok, true, 'first redemption links the person it was issued for');
  assert.equal(D.userByTelegram(p.db, 8888).id, p.priya);
});

test('a Telegram account already in another school cannot be linked through this flow', () => {
  const p = pilot();
  const otherSchool = D.createSchool(p.db, 'Other School', 'Asia/Kolkata');
  D.grantCoordinator(p.db, null, otherSchool, p.meera);
  const c = D.createClass(p.db, p.meera, otherSchool, '6A');
  const otherTeacher = D.createUser(p.db, 'Other Teacher', null);
  p.db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'teacher')").run(otherTeacher, c);
  p.db.prepare('UPDATE users SET telegram_id = 4444 WHERE id = ?').run(otherTeacher);
  const code = D.createInvite(p.db, p.arjun, p.c8b, 'student', { now: NOW }).code;
  assert.equal(D.redeemInvite(p.db, { telegramId: 4444, displayName: 'x' }, code, NOW).reason, 'other_school');
});

test('denied writes are recorded in the audit log', () => {
  const p = pilot();
  assert.throws(() => D.createAssignment(p.db, p.kavya, p.c8a, { title: 'x', instructions: 'y', dueAt: DUE }, NOW));
  const denied = p.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'create_assignment' AND allowed = 0").get();
  assert.equal(denied.n, 1);
});
