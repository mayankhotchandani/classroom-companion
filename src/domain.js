// Domain layer: every read and write goes through here, and every write checks access on the server.
// Routes (Mini App) and bot handlers never touch SQL directly and never trust client-supplied roles.
import crypto from 'node:crypto';
import { resolveDue, formatLocal } from './time.js';
import { log } from './logger.js';

export class DomainError extends Error {
  constructor(code, message = code) {
    super(message);
    this.code = code;
  }
}

export const OPEN_STATES = ['assigned', 'acknowledged', 'in_progress', 'blocked', 'needs_revision'];
export const SILENT_AFTER_MS = 48 * 60 * 60 * 1000;

// ---------- transactions and audit ----------

// Nest-safe: the outermost call opens a transaction, inner calls use savepoints.
const depths = new WeakMap();
export function tx(db, fn) {
  const depth = depths.get(db) ?? 0;
  const sp = `sp_${depth}`;
  db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
  depths.set(db, depth + 1);
  try {
    const out = fn();
    depths.set(db, depth);
    db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
    return out;
  } catch (err) {
    depths.set(db, depth);
    db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw err;
  }
}

function audit(db, actorId, action, target, allowed, detail = null) {
  db.prepare('INSERT INTO audit_log (actor_id, action, target, allowed, detail) VALUES (?, ?, ?, ?, ?)')
    .run(actorId ?? null, action, target ?? null, allowed ? 1 : 0, detail ? JSON.stringify(detail) : null);
}

// ---------- access checks ----------

export function isTeacherOf(db, userId, classId) {
  return !!db.prepare("SELECT 1 FROM class_members WHERE user_id = ? AND class_id = ? AND role = 'teacher'").get(userId, classId);
}

export function isStudentIn(db, userId, classId) {
  return !!db.prepare("SELECT 1 FROM class_members WHERE user_id = ? AND class_id = ? AND role = 'student'").get(userId, classId);
}

export function isCoordinatorOf(db, userId, schoolId) {
  return !!db.prepare("SELECT 1 FROM school_roles WHERE user_id = ? AND school_id = ? AND role = 'coordinator'").get(userId, schoolId);
}

function requireTeacher(db, actorId, classId, action) {
  const ok = isTeacherOf(db, actorId, classId);
  audit(db, actorId, action, `class:${classId}`, ok);
  if (!ok) throw new DomainError('forbidden', 'Not a teacher of this class');
}

function requireCoordinator(db, actorId, schoolId, action) {
  const ok = isCoordinatorOf(db, actorId, schoolId);
  audit(db, actorId, action, `school:${schoolId}`, ok);
  if (!ok) throw new DomainError('forbidden', 'Not a coordinator of this school');
}

export function userByTelegram(db, telegramId) {
  if (telegramId == null) return null;
  return db.prepare('SELECT * FROM users WHERE telegram_id = ?').get(Number(telegramId)) ?? null;
}

export function classOf(db, classId) {
  return db.prepare('SELECT * FROM classes WHERE id = ?').get(classId) ?? null;
}

// ---------- school bootstrap and onboarding ----------

export function createSchool(db, name, timezone = 'Asia/Kolkata') {
  return db.prepare('INSERT INTO schools (name, timezone) VALUES (?, ?)').run(name, timezone).lastInsertRowid;
}

export function createUser(db, displayName, telegramId = null) {
  return db.prepare('INSERT INTO users (display_name, telegram_id) VALUES (?, ?)')
    .run(displayName, telegramId == null ? null : Number(telegramId)).lastInsertRowid;
}

export function grantCoordinator(db, actorId, schoolId, userId) {
  // The first coordinator is granted by the seed script (actorId null); after that, only coordinators can add others.
  if (actorId != null) requireCoordinator(db, actorId, schoolId, 'grant_coordinator');
  db.prepare("INSERT OR IGNORE INTO school_roles (user_id, school_id, role) VALUES (?, ?, 'coordinator')").run(userId, schoolId);
}

export function createClass(db, actorId, schoolId, name) {
  requireCoordinator(db, actorId, schoolId, 'create_class');
  const id = db.prepare('INSERT INTO classes (school_id, name) VALUES (?, ?)').run(schoolId, name).lastInsertRowid;
  log('class_created', { classId: id, schoolId, actorId });
  return id;
}

// Codes look like CC-7K2M-Q9WX. Only a hash is stored, so a leaked database does not leak codes.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I to reduce mistyping
export function hashInviteCode(code) {
  return crypto.createHash('sha256').update(code.replace(/[\s-]/g, '').toUpperCase()).digest('hex');
}

export function createInvite(db, actorId, classId, role, { ttlHours = 72, now = new Date(), targetUserId = null } = {}) {
  const cls = classOf(db, classId);
  if (!cls) throw new DomainError('not_found', 'Class not found');
  if (role === 'student') requireTeacher(db, actorId, classId, 'create_student_invite');
  else if (role === 'teacher') requireCoordinator(db, actorId, cls.school_id, 'create_teacher_invite');
  else throw new DomainError('bad_role');
  if (targetUserId != null) {
    const t = db.prepare('SELECT telegram_id FROM users WHERE id = ?').get(targetUserId);
    if (!t) throw new DomainError('not_found', 'Person not found');
    if (t.telegram_id != null) throw new DomainError('already_linked');
  }

  const bytes = crypto.randomBytes(8);
  let raw = '';
  for (const b of bytes) raw += CODE_ALPHABET[b % CODE_ALPHABET.length];
  const code = `CC-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
  const expires = new Date(now.getTime() + ttlHours * 3600_000).toISOString();
  db.prepare(`INSERT INTO invites (code_hash, school_id, class_id, role, target_user_id, created_by, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(hashInviteCode(code), cls.school_id, classId, role, targetUserId, actorId, expires);
  log('invite_created', { classId, role, actorId });
  return { code, expiresAt: expires };
}

// Links a Telegram account to an invite. Returns a reason code instead of throwing for user-facing errors.
export function redeemInvite(db, { telegramId, displayName }, code, now = new Date()) {
  return tx(db, () => {
    const inv = db.prepare('SELECT * FROM invites WHERE code_hash = ?').get(hashInviteCode(code));
    if (!inv) return { ok: false, reason: 'invalid_code' };
    if (inv.used_by != null) return { ok: false, reason: 'code_already_used' };
    if (new Date(inv.expires_at) <= now) return { ok: false, reason: 'code_expired' };

    let user = userByTelegram(db, telegramId);
    if (!user && inv.target_user_id != null) {
      // Pre-registered person: link this Telegram account to their existing record, once.
      const target = db.prepare('SELECT * FROM users WHERE id = ?').get(inv.target_user_id);
      if (target.telegram_id != null) return { ok: false, reason: 'code_already_used' };
      db.prepare('UPDATE users SET telegram_id = ? WHERE id = ?').run(Number(telegramId), target.id);
      user = { id: target.id };
    } else if (!user) {
      user = { id: createUser(db, displayName || 'Unnamed', telegramId) };
    }
    if (inv.target_user_id != null && user.id !== inv.target_user_id) {
      audit(db, user.id, 'redeem_invite', `class:${inv.class_id}`, false, { reason: 'wrong_person' });
      return { ok: false, reason: 'wrong_person' };
    }

    // Cross-school guard: one person cannot be a member of a different school through this flow.
    const otherSchool = db.prepare(`
      SELECT 1 FROM class_members cm JOIN classes c ON c.id = cm.class_id
      WHERE cm.user_id = ? AND c.school_id != ?`).get(user.id, inv.school_id);
    if (otherSchool) {
      audit(db, user.id, 'redeem_invite', `class:${inv.class_id}`, false, { reason: 'other_school' });
      return { ok: false, reason: 'other_school' };
    }

    db.prepare('INSERT OR IGNORE INTO class_members (user_id, class_id, role) VALUES (?, ?, ?)').run(user.id, inv.class_id, inv.role);
    db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ?').run(user.id, now.toISOString(), inv.id);
    audit(db, user.id, 'redeem_invite', `class:${inv.class_id}`, true, { role: inv.role });
    log('invite_redeemed', { classId: inv.class_id, role: inv.role, userId: user.id });
    return { ok: true, userId: user.id, classId: inv.class_id, role: inv.role };
  });
}

// ---------- assignments ----------

function classStudentIds(db, classId) {
  return db.prepare("SELECT user_id FROM class_members WHERE class_id = ? AND role = 'student' ORDER BY user_id")
    .all(classId).map((r) => r.user_id);
}

// Creates an assignment for a class, a group of its students, or one student. Targets outside the class are rejected.
export function createAssignment(db, actorId, classId, { title, instructions, dueAt, targetStudentIds = null }, now = new Date()) {
  requireTeacher(db, actorId, classId, 'create_assignment');
  if (!title || !instructions) throw new DomainError('missing_fields');
  const due = dueAt instanceof Date ? dueAt : new Date(dueAt);
  if (!(due > now)) throw new DomainError('due_in_past');

  const classStudents = new Set(classStudentIds(db, classId));
  let targets;
  if (targetStudentIds == null) targets = [...classStudents];
  else {
    targets = [...new Set(targetStudentIds)];
    if (targets.length === 0 || targets.some((id) => !classStudents.has(id))) {
      audit(db, actorId, 'target_students', `class:${classId}`, false);
      throw new DomainError('target_outside_class');
    }
  }
  if (targets.length === 0) throw new DomainError('class_has_no_students');

  return tx(db, () => {
    const id = db.prepare(`INSERT INTO assignments (school_id, class_id, created_by, title, instructions, due_at)
      VALUES ((SELECT school_id FROM classes WHERE id = ?), ?, ?, ?, ?, ?)`)
      .run(classId, classId, actorId, title, instructions, due.toISOString()).lastInsertRowid;
    const ins = db.prepare('INSERT INTO recipients (assignment_id, student_id, state, last_activity_at) VALUES (?, ?, ?, ?)');
    for (const sid of targets) ins.run(id, sid, 'assigned', now.toISOString());
    log('assignment_created', { assignmentId: id, classId, actorId, recipients: targets.length, dueAt: due.toISOString() });
    return { assignmentId: id, recipients: targets.length };
  });
}

export function assignmentOf(db, assignmentId) {
  return db.prepare('SELECT * FROM assignments WHERE id = ?').get(assignmentId) ?? null;
}

// Corrections after students were notified. Each affected student gets a 'correction' event so the change is visible.
export function correctAssignment(db, actorId, assignmentId, { title, instructions, dueAt } = {}, now = new Date()) {
  const a = assignmentOf(db, assignmentId);
  if (!a) throw new DomainError('not_found');
  requireTeacher(db, actorId, a.class_id, 'correct_assignment');
  if (a.status === 'cancelled') throw new DomainError('cancelled');

  const changes = [];
  if (dueAt) {
    const due = dueAt instanceof Date ? dueAt : new Date(dueAt);
    if (!(due > now)) throw new DomainError('due_in_past');
    changes.push(`due ${formatLocal(due, 'Asia/Kolkata')}`);
    db.prepare('UPDATE assignments SET due_at = ?, updated_at = ? WHERE id = ?').run(due.toISOString(), now.toISOString(), assignmentId);
  }
  if (title) { changes.push('title'); db.prepare('UPDATE assignments SET title = ? WHERE id = ?').run(title, assignmentId); }
  if (instructions) { changes.push('instructions'); db.prepare('UPDATE assignments SET instructions = ? WHERE id = ?').run(instructions, assignmentId); }
  if (changes.length === 0) throw new DomainError('nothing_to_change');

  return tx(db, () => {
    const recips = db.prepare('SELECT student_id FROM recipients WHERE assignment_id = ?').all(assignmentId);
    const body = `Updated: ${changes.join(', ')}`;
    for (const r of recips) addEvent(db, { assignmentId, studentId: r.student_id, actorId, kind: 'correction', body, key: null, now });
    log('assignment_corrected', { assignmentId, actorId, changes });
    return { notifyStudentIds: recips.map((r) => r.student_id), changes };
  });
}

export function cancelAssignment(db, actorId, assignmentId, now = new Date()) {
  const a = assignmentOf(db, assignmentId);
  if (!a) throw new DomainError('not_found');
  requireTeacher(db, actorId, a.class_id, 'cancel_assignment');
  return tx(db, () => {
    db.prepare("UPDATE assignments SET status = 'cancelled', updated_at = ? WHERE id = ?").run(now.toISOString(), assignmentId);
    const recips = db.prepare('SELECT student_id FROM recipients WHERE assignment_id = ?').all(assignmentId);
    for (const r of recips) addEvent(db, { assignmentId, studentId: r.student_id, actorId, kind: 'correction', body: 'Cancelled by teacher', key: null, now });
    log('assignment_cancelled', { assignmentId, actorId });
    return { notifyStudentIds: recips.map((r) => r.student_id) };
  });
}

// ---------- drafts (confirm-before-create) ----------

export function createDraft(db, teacherId, classId, payload, now = new Date()) {
  requireTeacher(db, teacherId, classId, 'draft_assignment');
  return db.prepare('INSERT INTO drafts (teacher_id, class_id, payload, created_at) VALUES (?, ?, ?, ?)')
    .run(teacherId, classId, JSON.stringify(payload), now.toISOString()).lastInsertRowid;
}

// Confirming the same draft twice returns the same assignment and creates nothing new.
export function confirmDraft(db, teacherId, draftId, now = new Date()) {
  return tx(db, () => {
    const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
    if (!d || d.teacher_id !== teacherId) {
      audit(db, teacherId, 'confirm_draft', `draft:${draftId}`, false);
      throw new DomainError('not_found');
    }
    if (d.status === 'confirmed') return { assignmentId: d.assignment_id, duplicate: true };
    if (d.status === 'cancelled') throw new DomainError('draft_cancelled');
    const p = JSON.parse(d.payload);
    const { assignmentId } = createAssignment(db, teacherId, d.class_id, {
      title: p.title, instructions: p.instructions, dueAt: p.dueAt,
      targetStudentIds: p.targetStudentIds ?? null,
    }, now);
    db.prepare("UPDATE drafts SET status = 'confirmed', assignment_id = ? WHERE id = ?").run(assignmentId, draftId);
    return { assignmentId, duplicate: false };
  });
}

export function cancelDraft(db, teacherId, draftId) {
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(draftId);
  if (!d || d.teacher_id !== teacherId) throw new DomainError('not_found');
  if (d.status === 'pending') db.prepare("UPDATE drafts SET status = 'cancelled' WHERE id = ?").run(draftId);
}

// ---------- student actions ----------

function addEvent(db, { assignmentId, studentId, actorId, kind, body = null, fileRef = null, key = null, now = new Date() }) {
  if (key && db.prepare('SELECT 1 FROM events WHERE idempotency_key = ?').get(key)) return false;
  db.prepare(`INSERT INTO events (assignment_id, student_id, actor_id, kind, body, file_ref, idempotency_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(assignmentId, studentId, actorId, kind, body, fileRef, key, now.toISOString());
  return true;
}

// Student action from Telegram. Only the student who is a recipient can act; everything else gets the same
// "not found" answer, so students cannot probe other students' assignments.
export function recordStudentAction(db, { telegramId, assignmentId, kind, body = null, fileRef = null, idempotencyKey = null }, now = new Date()) {
  const user = userByTelegram(db, telegramId);
  const rec = user && db.prepare('SELECT * FROM recipients WHERE assignment_id = ? AND student_id = ?').get(assignmentId, user.id);
  if (!rec) {
    audit(db, user?.id ?? null, 'student_action', `assignment:${assignmentId}`, false, { kind });
    throw new DomainError('not_found');
  }
  const a = assignmentOf(db, assignmentId);
  if (a.status === 'cancelled') throw new DomainError('cancelled');

  return tx(db, () => {
    const inserted = addEvent(db, { assignmentId, studentId: user.id, actorId: user.id, kind, body, fileRef, key: idempotencyKey, now });
    if (!inserted) return { duplicate: true, state: rec.state };

    let state = rec.state;
    const t = now.toISOString();
    if (kind === 'ack' && state === 'assigned') state = 'acknowledged';
    else if (kind === 'progress' && ['assigned', 'acknowledged', 'blocked', 'needs_revision'].includes(state)) state = 'in_progress';
    else if (kind === 'blocked' && state !== 'submitted' && state !== 'completed') state = 'blocked';
    else if (kind === 'submission' && state !== 'completed') state = 'submitted';
    // 'help' does not change state; it surfaces in the teacher's attention list.

    const blockedReason = kind === 'blocked' ? body : (state === 'blocked' ? rec.blocked_reason : null);
    const submittedAt = kind === 'submission' ? t : rec.submitted_at;
    const ackAt = kind === 'ack' && !rec.acknowledged_at ? t : rec.acknowledged_at;
    db.prepare(`UPDATE recipients SET state = ?, blocked_reason = ?, last_activity_at = ?, submitted_at = ?, acknowledged_at = ?
      WHERE assignment_id = ? AND student_id = ?`).run(state, blockedReason, t, submittedAt, ackAt, assignmentId, user.id);

    log(kind === 'submission' ? 'submission_received' : 'student_action', { assignmentId, studentId: user.id, kind, state });
    return { duplicate: false, state, assignmentTitle: a.title, classId: a.class_id };
  });
}

// ---------- teacher feedback ----------

export function sendFeedback(db, actorId, assignmentId, studentId, { body, verdict, idempotencyKey = null }, now = new Date()) {
  const a = assignmentOf(db, assignmentId);
  if (!a) throw new DomainError('not_found');
  requireTeacher(db, actorId, a.class_id, 'send_feedback');
  if (!['complete', 'revise'].includes(verdict)) throw new DomainError('bad_verdict');
  if (!body || !body.trim()) throw new DomainError('empty_feedback');

  return tx(db, () => {
    const rec = db.prepare('SELECT * FROM recipients WHERE assignment_id = ? AND student_id = ?').get(assignmentId, studentId);
    if (!rec) throw new DomainError('not_found');
    if (!['submitted', 'needs_revision', 'completed'].includes(rec.state)) throw new DomainError('nothing_submitted');
    if (idempotencyKey && db.prepare('SELECT 1 FROM feedback WHERE assignment_id = ? AND student_id = ? AND body = ? AND created_at > ?')
      .get(assignmentId, studentId, body, new Date(now.getTime() - 60_000).toISOString())) {
      return { duplicate: true };
    }
    const submission = db.prepare("SELECT id FROM events WHERE assignment_id = ? AND student_id = ? AND kind = 'submission' ORDER BY id DESC LIMIT 1")
      .get(assignmentId, studentId);
    db.prepare('INSERT INTO feedback (assignment_id, student_id, teacher_id, submission_event_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(assignmentId, studentId, actorId, submission?.id ?? null, body.trim(), now.toISOString());
    const state = verdict === 'complete' ? 'completed' : 'needs_revision';
    db.prepare('UPDATE recipients SET state = ?, last_activity_at = ? WHERE assignment_id = ? AND student_id = ?')
      .run(state, now.toISOString(), assignmentId, studentId);
    addEvent(db, { assignmentId, studentId, actorId, kind: 'feedback', body: body.trim(), now });
    log('feedback_sent', { assignmentId, studentId, teacherId: actorId, verdict });
    return { duplicate: false, state };
  });
}

// ---------- views (scoped reads) ----------

// Students see only their own rows and only feedback addressed to them.
export function studentAssignments(db, studentId) {
  return db.prepare(`
    SELECT a.id, a.title, a.instructions, a.due_at, a.status, c.name AS class_name,
           r.state, r.blocked_reason, r.submitted_at
    FROM recipients r
    JOIN assignments a ON a.id = r.assignment_id
    JOIN classes c ON c.id = a.class_id
    WHERE r.student_id = ?
    ORDER BY a.due_at ASC`).all(studentId).map((row) => ({
    ...row,
    feedback: db.prepare('SELECT body, created_at FROM feedback WHERE assignment_id = ? AND student_id = ? ORDER BY id')
      .all(row.id, studentId),
  }));
}

// What needs a teacher's attention, with reasons. Deterministic on purpose: the model never decides who is at risk.
export function attentionItems(db, teacherId, now = new Date()) {
  const rows = db.prepare(`
    SELECT a.id AS assignment_id, a.title, a.due_at, a.status, a.class_id, c.name AS class_name,
           u.id AS student_id, u.display_name AS student_name, u.telegram_id AS student_tg,
           r.state, r.blocked_reason, r.last_activity_at, r.submitted_at, a.created_at
    FROM recipients r
    JOIN assignments a ON a.id = r.assignment_id
    JOIN classes c ON c.id = a.class_id
    JOIN users u ON u.id = r.student_id
    JOIN class_members tm ON tm.class_id = a.class_id AND tm.user_id = ? AND tm.role = 'teacher'
    WHERE a.status = 'assigned'`).all(teacherId);

  const items = [];
  for (const r of rows) {
    const reasons = [];
    const due = new Date(r.due_at);
    const lastSeen = new Date(r.last_activity_at || r.created_at);
    const open = OPEN_STATES.includes(r.state);
    if (open && due < now) reasons.push({ code: 'overdue', priority: 1 });
    if (r.state === 'blocked') reasons.push({ code: 'blocked', priority: 2, detail: r.blocked_reason });
    if (r.state === 'submitted') reasons.push({ code: 'awaiting_review', priority: 3 });
    // Not on Telegram yet: the teacher must know, since the student cannot receive or answer anything.
    if (open && r.student_tg == null) reasons.push({ code: 'not_linked', priority: 2 });
    if (open && now - lastSeen > SILENT_AFTER_MS && r.state !== 'blocked') reasons.push({ code: 'silent', priority: 4 });
    if (open && r.state !== 'blocked') {
      const help = db.prepare("SELECT 1 FROM events WHERE assignment_id = ? AND student_id = ? AND kind = 'help' AND created_at > ?")
        .get(r.assignment_id, r.student_id, new Date(now.getTime() - SILENT_AFTER_MS).toISOString());
      if (help) reasons.push({ code: 'asked_for_help', priority: 2 });
    }
    if (reasons.length === 0) continue;
    reasons.sort((x, y) => x.priority - y.priority);
    items.push({
      assignmentId: r.assignment_id, assignmentTitle: r.title, dueAt: r.due_at, classId: r.class_id,
      className: r.class_name, studentId: r.student_id, studentName: r.student_name, state: r.state,
      reasons, topPriority: reasons[0].priority,
    });
  }
  items.sort((a, b) => a.topPriority - b.topPriority || new Date(a.dueAt) - new Date(b.dueAt));
  return items;
}

// Teacher class view: assignment list with per-state counts, and a short activity feed (kinds and times, not raw chat).
export function teacherClassView(db, teacherId, classId) {
  requireTeacherRead(db, teacherId, classId);
  const assignments = db.prepare(`
    SELECT a.id, a.title, a.due_at, a.status FROM assignments a WHERE a.class_id = ? ORDER BY a.due_at DESC`).all(classId)
    .map((a) => ({
      ...a,
      counts: Object.fromEntries(db.prepare('SELECT state, COUNT(*) AS n FROM recipients WHERE assignment_id = ? GROUP BY state')
        .all(a.id).map((r) => [r.state, r.n])),
    }));
  const students = db.prepare(`
    SELECT u.id, u.display_name FROM class_members cm JOIN users u ON u.id = cm.user_id
    WHERE cm.class_id = ? AND cm.role = 'student' ORDER BY u.display_name`).all(classId);
  const activity = db.prepare(`
    SELECT e.kind, e.created_at, u.display_name AS student_name, a.title
    FROM events e JOIN assignments a ON a.id = e.assignment_id
    LEFT JOIN users u ON u.id = e.student_id
    WHERE a.class_id = ? ORDER BY e.id DESC LIMIT 20`).all(classId);
  return { classId, className: classOf(db, classId).name, assignments, students, activity };
}

function requireTeacherRead(db, userId, classId) {
  if (!isTeacherOf(db, userId, classId)) throw new DomainError('forbidden');
}

// Assignment detail for a teacher of that class: per-student state, reasons, and feedback history.
export function teacherAssignmentDetail(db, teacherId, assignmentId) {
  const a = assignmentOf(db, assignmentId);
  if (!a) throw new DomainError('not_found');
  requireTeacherRead(db, teacherId, a.class_id);
  const recipients = db.prepare(`
    SELECT u.id AS student_id, u.display_name, r.state, r.blocked_reason, r.last_activity_at, r.submitted_at
    FROM recipients r JOIN users u ON u.id = r.student_id
    WHERE r.assignment_id = ? ORDER BY u.display_name`).all(assignmentId);
  return { ...a, recipients };
}

// Submissions a teacher of the class can open: text and attachment reference, per student, newest first.
export function teacherSubmissions(db, teacherId, assignmentId) {
  const a = assignmentOf(db, assignmentId);
  if (!a) throw new DomainError('not_found');
  requireTeacherRead(db, teacherId, a.class_id);
  return db.prepare(`SELECT e.id, e.body, e.file_ref, e.created_at, e.student_id, u.display_name AS student_name
    FROM events e JOIN users u ON u.id = e.student_id
    WHERE e.assignment_id = ? AND e.kind = 'submission' ORDER BY e.id DESC`).all(assignmentId);
}

// One submission, only if the caller teaches the class it belongs to.
export function submissionForTeacher(db, teacherId, eventId) {
  const e = db.prepare(`SELECT e.id, e.file_ref, a.class_id FROM events e JOIN assignments a ON a.id = e.assignment_id
    WHERE e.id = ? AND e.kind = 'submission'`).get(eventId);
  if (!e) throw new DomainError('not_found');
  requireTeacherRead(db, teacherId, e.class_id);
  return e;
}

// Coordinator: school-wide operational health only. No submission content, no feedback text.
export function coordinatorOverview(db, coordinatorId, schoolId, now = new Date()) {
  requireCoordinator(db, coordinatorId, schoolId, 'view_school_overview');
  const classes = db.prepare('SELECT id, name FROM classes WHERE school_id = ? ORDER BY name').all(schoolId);
  return classes.map((c) => {
    const items = attentionItems(db, teacherIdForClass(db, c.id) ?? -1, now).filter((i) => i.classId === c.id);
    return {
      classId: c.id, className: c.name,
      openAssignments: db.prepare("SELECT COUNT(*) AS n FROM assignments WHERE class_id = ? AND status = 'assigned'").get(c.id).n,
      needsAttention: items.length,
      overdue: items.filter((i) => i.reasons.some((r) => r.code === 'overdue')).length,
      blocked: items.filter((i) => i.reasons.some((r) => r.code === 'blocked')).length,
    };
  });
}

function teacherIdForClass(db, classId) {
  return db.prepare("SELECT user_id FROM class_members WHERE class_id = ? AND role = 'teacher' LIMIT 1").get(classId)?.user_id ?? null;
}
