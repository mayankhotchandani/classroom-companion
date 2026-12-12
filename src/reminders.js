// Reminder policy. Deterministic: the model only writes the wording of a reminder.
//
//  State / situation                       Student gets                    Teacher gets
//  --------------------------------------  ------------------------------  -----------------------------
//  assigned, not acknowledged after 24h    "not_acknowledged" (daily)      -
//  open, due within 24h                    "due_soon" (once per due date)  -
//  open, past due                          "overdue" (once per day)        -
//  needs_revision                          "revision" (once per day)       -
//  blocked                                 nothing (no nagging)            "blocked" alert (once per day)
//  not linked to Telegram yet              nothing possible                "not_linked" alert (once per day)
//  silent 48h+ (any open state)            covered by the rows above       shown in the attention list
//
//  Quiet hours (21:00-07:00 school time) suppress everything, including teacher alerts.
//  Every reminder is recorded with a unique (assignment, student, kind, slot), so re-running the job,
//  including after a restart, never sends the same reminder twice.
import { formatLocal, inQuietHours, localParts } from './time.js';
import { OPEN_STATES } from './domain.js';
import { log } from './logger.js';

const DAY = 24 * 3600_000;

export async function runReminders(db, { llm, sendToTelegram, now = new Date(), manual = false }) {
  const schoolRows = db.prepare('SELECT id, timezone FROM schools').all();
  const result = { sent: 0, skipped: 0, quietHours: false, manual };

  for (const school of schoolRows) {
    if (inQuietHours(now, school.timezone)) {
      result.quietHours = true;
      if (!manual) continue;
      // Manual demo runs can override quiet hours, but the override is logged.
      log('reminder_quiet_hours_override', { schoolId: school.id, manual: true });
    }
    const daySlot = localDateSlot(now, school.timezone);

    const rows = db.prepare(`
      SELECT r.assignment_id, r.student_id, r.state, r.blocked_reason, r.last_activity_at,
             a.title, a.due_at, a.created_at, a.class_id,
             u.display_name AS student_name, u.telegram_id AS student_tg
      FROM recipients r
      JOIN assignments a ON a.id = r.assignment_id
      JOIN users u ON u.id = r.student_id
      JOIN classes c ON c.id = a.class_id
      WHERE c.school_id = ? AND a.status = 'assigned'`).all(school.id);

    for (const r of rows) {
      const due = new Date(r.due_at);
      const plan = [];
      const open = OPEN_STATES.includes(r.state);

      if (r.state === 'assigned' && now - new Date(r.created_at) > DAY) plan.push({ kind: 'not_acknowledged', slot: daySlot, to: 'student' });
      if (open && r.state !== 'blocked' && due > now && due - now <= DAY) plan.push({ kind: 'due_soon', slot: `due:${r.due_at.slice(0, 10)}`, to: 'student' });
      if (open && r.state !== 'blocked' && due <= now) plan.push({ kind: 'overdue', slot: daySlot, to: 'student' });
      if (r.state === 'needs_revision') plan.push({ kind: 'revision', slot: daySlot, to: 'student' });
      if (r.state === 'blocked') plan.push({ kind: 'blocked', slot: daySlot, to: 'teacher' });
      if (open && !r.student_tg) plan.push({ kind: 'not_linked', slot: daySlot, to: 'teacher' });

      for (const step of plan) {
        const target = step.to === 'student' ? r.student_tg : null;
        if (step.to === 'student' && !target) {
          result.skipped++;
          continue;
        }
        // Teacher alerts go to all teachers of the class who are linked on Telegram.
        const recipients = step.to === 'student'
          ? [target]
          : db.prepare(`SELECT u.telegram_id FROM class_members cm JOIN users u ON u.id = cm.user_id
              WHERE cm.class_id = ? AND cm.role = 'teacher' AND u.telegram_id IS NOT NULL`).all(r.class_id).map((x) => x.telegram_id);
        if (recipients.length === 0) { result.skipped++; continue; }

        const dueText = formatLocal(due, school.timezone);
        const claimed = db.prepare(`INSERT OR IGNORE INTO reminders (assignment_id, student_id, kind, slot, text)
          VALUES (?, ?, ?, ?, '')`).run(r.assignment_id, r.student_id, step.kind, step.slot);
        if (claimed.changes === 0) { result.skipped++; continue; } // already sent for this slot

        try {
          let text;
          if (step.to === 'student') {
            text = await llm.composeReminder({
              kind: step.kind, assignmentTitle: r.title, dueText,
              studentFirstName: r.student_name.split(' ')[0],
            });
          } else {
            text = teacherAlertText(step.kind, r.student_name, r.title);
          }
          for (const tg of recipients) await sendToTelegram(tg, text);
          db.prepare('UPDATE reminders SET text = ? WHERE assignment_id = ? AND student_id = ? AND kind = ? AND slot = ?')
            .run(text, r.assignment_id, r.student_id, step.kind, step.slot);
          log('reminder_sent', { assignmentId: r.assignment_id, studentId: r.student_id, kind: step.kind, to: step.to, manual });
          result.sent++;
        } catch (err) {
          // Delivery failed: release the claim so the next run retries. Nothing is lost and nothing is double-sent.
          db.prepare('DELETE FROM reminders WHERE assignment_id = ? AND student_id = ? AND kind = ? AND slot = ?')
            .run(r.assignment_id, r.student_id, step.kind, step.slot);
          log('reminder_delivery_failed', { assignmentId: r.assignment_id, kind: step.kind, reason: err.message?.slice(0, 80) });
          result.skipped++;
        }
      }
    }
  }
  return result;
}

function teacherAlertText(kind, studentName, title) {
  if (kind === 'blocked') return `${studentName} says they are blocked on "${title}". Open the Mini App to reply or give feedback.`;
  if (kind === 'not_linked') return `${studentName} has not linked Telegram yet, so "${title}" cannot reach them. Share their invite code again.`;
  return `Update on ${studentName}: ${title}`;
}

function localDateSlot(now, timeZone) {
  const p = localParts(now, timeZone);
  return `day:${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}
