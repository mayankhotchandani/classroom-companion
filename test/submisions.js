// Teachers see submitted work for their own classes only, and students never see other students' submissions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as D from '../src/domain.js';
import { pilot, NOW } from './helpers.js';

const DUE = new Date(NOW.getTime() + 2 * 24 * 3600_000);

function withSubmission() {
  const p = pilot();
  p.db.prepare('UPDATE users SET telegram_id = 2001 WHERE id = ?').run(p.aarav);
  const { assignmentId } = D.createAssignment(p.db, p.arjun, p.c8b, { title: 'Ex 4.2', instructions: 'q1-q8', dueAt: DUE }, NOW);
  D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'submission', body: 'Q1: 4, Q2: 7', idempotencyKey: 'tg:1' }, NOW);
  D.recordStudentAction(p.db, { telegramId: 2001, assignmentId, kind: 'submission', fileRef: 'photo-file-id', idempotencyKey: 'tg:2' }, NOW);
  return { ...p, assignmentId };
}

test('a teacher of the class sees each student submission with its text and attachment', () => {
  const p = withSubmission();
  const items = D.teacherSubmissions(p.db, p.arjun, p.assignmentId);
  assert.equal(items.length, 2);
  assert.equal(items[0].student_name, 'Aarav Kumar');
  assert.equal(items[0].file_ref, 'photo-file-id');
  assert.equal(items[1].body, 'Q1: 4, Q2: 7');
});

test('a teacher of another class cannot see the submissions', () => {
  const p = withSubmission();
  // Kavya teaches 8B too, so use a teacher with no link: create one for 8A only
  const outsider = D.createUser(p.db, 'Other Teacher', null);
  p.db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'teacher')").run(outsider, p.c8a);
  assert.throws(() => D.teacherSubmissions(p.db, outsider, p.assignmentId), (e) => e.code === 'forbidden');
});

test('a student cannot read submissions, including their own, through the teacher view', () => {
  const p = withSubmission();
  assert.throws(() => D.teacherSubmissions(p.db, p.aarav, p.assignmentId), (e) => e.code === 'forbidden');
  const row = p.db.prepare("SELECT id FROM events WHERE kind = 'submission' LIMIT 1").get();
  assert.throws(() => D.submissionForTeacher(p.db, p.aarav, row.id), (e) => e.code === 'forbidden');
});

test('a missing submission id is not found', () => {
  const p = withSubmission();
  assert.throws(() => D.submissionForTeacher(p.db, p.arjun, 99999), (e) => e.code === 'not_found');
});
