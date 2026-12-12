// Telegram bot: thin transport + update routing. All business rules live in domain.js; this file only translates.
// Idempotency: every update_id is processed once (processed_updates); duplicate taps and retries are no-ops.
import dns from 'node:dns';
import { log } from './logger.js';

// Hosts with working IPv6 but broken IPv6 routes time out on Telegram; prefer IPv4 first.
dns.setDefaultResultOrder?.('ipv4first');
import { resolveDue, formatLocal } from './time.js';
import * as D from './domain.js';

export class BotAPI {
  constructor(token, fetchImpl = fetch) {
    this.token = token;
    this.fetch = fetchImpl;
  }

  async call(method, params = {}, attempts = 3) {
    let res;
    for (let i = 1; ; i++) {
      try {
        res = await this.fetch(`https://api.telegram.org/bot${this.token}/${method}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(params),
          signal: AbortSignal.timeout(35_000),
        });
        break;
      } catch (err) {
        // Retry network-level failures with a short backoff. A timed-out send may already have arrived;
        // that duplicate risk is small next to a student getting no reply at all.
        if (i < attempts && method !== 'getUpdates') {
          await new Promise((r) => setTimeout(r, 1000 * i));
          continue;
        }
        // "fetch failed" hides the real cause; the underlying network code (ENOTFOUND, ETIMEDOUT, ...) is in err.cause.
        const code = err.cause?.code || err.cause?.message || err.name || 'unknown';
        throw new Error(`telegram_${method}_network: ${code}`);
      }
    }
    const json = await res.json().catch(() => ({}));
    if (!json.ok) throw new Error(`telegram_${method}_failed: ${json.description ?? res.status}`);
    return json.result;
  }

  sendMessage(chatId, text, extra = {}) {
    return this.call('sendMessage', { chat_id: chatId, text, ...extra });
  }
  answerCallback(id, text = '') {
    return this.call('answerCallbackQuery', { callback_query_id: id, text });
  }
  getUpdates(offset, timeout = 25) {
    return this.call('getUpdates', { offset, timeout, allowed_updates: ['message', 'callback_query'] });
  }
}

// Telegram rejects Mini App buttons without an https URL, which would fail the whole reply.
// Without one, the message is sent as plain text.
const OPEN_MENU = (url) => (url && url.startsWith('https://')
  ? { reply_markup: { inline_keyboard: [[{ text: 'Open Classroom', web_app: { url } }]] } }
  : {});

export function createBot({ db, llm, api, miniAppUrl, timezoneFor = () => 'Asia/Kolkata', now = () => new Date() }) {
  const reply = (chatId, text, extra) => api.sendMessage(chatId, text, extra);

  // ---------- outbound: assignments and feedback ----------

  async function notifyAssignment(assignmentId) {
    const a = D.assignmentOf(db, assignmentId);
    const cls = D.classOf(db, a.class_id);
    const tz = timezoneFor(a.school_id);
    const recips = db.prepare(`SELECT r.student_id, u.telegram_id, u.display_name FROM recipients r
      JOIN users u ON u.id = r.student_id WHERE r.assignment_id = ?`).all(assignmentId);
    const due = formatLocal(new Date(a.due_at), tz);
    let sent = 0;
    for (const r of recips) {
      if (!r.telegram_id) continue; // not linked yet: the teacher is alerted by the reminder job
      try {
        await reply(r.telegram_id,
          `New work from ${cls.name}\n\n${a.title}\n${a.instructions}\n\nDue: ${due}`,
          {
            reply_markup: {
              inline_keyboard: [[
                { text: 'Got it', callback_data: `ack:${assignmentId}` },
                { text: 'I am stuck', callback_data: `stuck:${assignmentId}` },
              ]],
            },
          });
        sent++;
      } catch (err) {
        log('telegram_send_failed', { assignmentId, reason: err.message.slice(0, 80) });
      }
    }
    return sent;
  }

  async function notifyUpdate(studentIds, assignmentId, text) {
    for (const sid of studentIds) {
      const u = db.prepare('SELECT telegram_id FROM users WHERE id = ?').get(sid);
      if (!u?.telegram_id) continue;
      try { await reply(u.telegram_id, text); } catch (err) { log('telegram_send_failed', { assignmentId }); }
    }
  }

  async function sendFeedback(studentId, assignmentId, body, verdict) {
    const u = db.prepare('SELECT telegram_id FROM users WHERE id = ?').get(studentId);
    const a = D.assignmentOf(db, assignmentId);
    const head = verdict === 'complete' ? `Feedback on "${a.title}": complete` : `Feedback on "${a.title}": please revise`;
    if (u?.telegram_id) {
      await reply(u.telegram_id, `${head}\n\n${body}`, OPEN_MENU(miniAppUrl));
    }
    log('feedback_delivered', { assignmentId, studentId, verdict });
  }

  // ---------- inbound ----------

  async function handleUpdate(update) {
    if (db.prepare('SELECT 1 FROM processed_updates WHERE update_id = ?').get(update.update_id)) {
      log('update_duplicate_ignored', { updateId: update.update_id });
      return;
    }
    try {
      if (update.callback_query) await onCallback(update.callback_query, update.update_id);
      else if (update.message) await onMessage(update.message, update.update_id);
    } catch (err) {
      // One bad update must never stop the poll loop. Log it and tell the user something safe.
      log('update_failed', { updateId: update.update_id, reason: (err.code ?? err.message ?? 'error').toString().slice(0, 160) });
      const chatId = update.message?.chat.id ?? update.callback_query?.message?.chat.id;
      if (chatId) await api.sendMessage(chatId, 'Something went wrong on my side. Please try again.').catch(() => {});
    } finally {
      db.prepare('INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)').run(update.update_id);
    }
  }

  async function onMessage(msg, updateId) {
    const chatId = msg.chat.id;
    const from = msg.from;
    const text = (msg.text || msg.caption || '').trim();
    let user = D.userByTelegram(db, from.id);

    if (/^\/start(\s|$)/.test(text) || /^\/join(\s|$)/.test(text)) {
      const code = text.split(/\s+/)[1];
      if (code) return redeem(chatId, from, code);
      if (!user) return reply(chatId, 'Welcome to Classroom Companion. Send the invite code your teacher gave you, for example CC-7K2M-Q9WX.');
      return reply(chatId, 'You are signed in. Open the Classroom app for your work.', OPEN_MENU(miniAppUrl));
    }
    if (/^\/help$/.test(text)) {
      return reply(chatId, 'Students: "got it", "progress", "stuck: <reason>", or send a photo or file to submit.\nTeachers: describe an assignment in plain words, then tap Confirm.');
    }
    if (/^CC-[A-Z0-9]{4}-[A-Z0-9]{4}$/i.test(text) && !user) return redeem(chatId, from, text);
    if (!user) return reply(chatId, 'I do not know this account yet. Send your invite code to get started.');

    const isTeacher = db.prepare("SELECT 1 FROM class_members WHERE user_id = ? AND role = 'teacher'").get(user.id);
    if (isTeacher && !db.prepare("SELECT 1 FROM class_members WHERE user_id = ? AND role = 'student'").get(user.id)) {
      return teacherMessage(chatId, user, text);
    }
    return studentMessage(chatId, user, msg, text, updateId);
  }

  async function redeem(chatId, from, code) {
    const res = D.redeemInvite(db, { telegramId: from.id, displayName: [from.first_name, from.last_name].filter(Boolean).join(' ') }, code, now());
    if (!res.ok) {
      const msg = {
        invalid_code: 'That code is not valid. Check it and try again, or ask your teacher for a new one.',
        code_already_used: 'That code was already used. Ask your teacher for a new one.',
        code_expired: 'That code has expired. Ask your teacher for a new one.',
        other_school: 'This account already belongs to another school, so I cannot link it here. Please ask your coordinator.',
        wrong_person: 'This code was issued for a different person. Please check the code, or ask your teacher for a new one.',
      }[res.reason] || 'That code could not be used. Please ask your teacher for a new one.';
      return reply(chatId, msg);
    }
    const cls = D.classOf(db, res.classId);
    return reply(chatId, `You are linked to ${cls.name} as a ${res.role}. Open the Classroom app to see your work.`, OPEN_MENU(miniAppUrl));
  }

  // ---------- teacher: natural-language assignment creation ----------

  async function teacherMessage(chatId, user, text) {
    const classes = db.prepare(`SELECT c.id, c.name, c.school_id FROM class_members cm JOIN classes c ON c.id = cm.class_id
      WHERE cm.user_id = ? AND cm.role = 'teacher' ORDER BY c.name`).all(user.id);
    if (classes.length === 0) return reply(chatId, 'You are not assigned to a class yet.');

    // Class selection is deterministic: "8B: do exercise 4.2" names the class; one class is the default.
    let cls = classes.length === 1 ? classes[0] : null;
    let body = text;
    const prefix = /^([^:]{1,30}):\s*(.+)$/s.exec(text);
    if (prefix) {
      const hit = classes.find((c) => c.name.toLowerCase() === prefix[1].trim().toLowerCase());
      if (hit) { cls = hit; body = prefix[2]; }
    }
    if (!cls) {
      return reply(chatId, `Which class is this for? Start your message with the class name, for example "${classes[0].name}: ${classes[0].name} exercise 4.2 due tomorrow".\nYour classes: ${classes.map((c) => c.name).join(', ')}`);
    }

    const tz = timezoneFor(cls.school_id);
    const students = db.prepare(`SELECT u.id, u.display_name FROM class_members cm JOIN users u ON u.id = cm.user_id
      WHERE cm.class_id = ? AND cm.role = 'student'`).all(cls.id);
    const parsed = await llm.parseAssignment(body, {
      today: new Date(now()).toISOString().slice(0, 10),
      classStudentNames: students.map((s) => s.display_name),
    });

    if (!parsed) return reply(chatId, 'The assistant is unavailable right now, so I could not read that. Please try again in a few minutes.');
    if (parsed.lowConfidence || parsed.intent !== 'assign') {
      return reply(chatId, 'I could not tell what to assign. Please say the work and when it is due, for example: "Exercise 4.2 questions 1 to 8, due tomorrow evening".');
    }

    const due = resolveDue(parsed.due, now(), tz);
    if (due.error) {
      return reply(chatId, `I could not work out the deadline (${due.error}). Please say the date, for example "next Friday" or "tomorrow 8pm".`);
    }

    let targetStudentIds = null;
    if (parsed.target_names && parsed.target_names.length) {
      const resolved = [];
      for (const name of parsed.target_names) {
        const n = name.trim().toLowerCase();
        const exact = students.filter((s) => s.display_name.toLowerCase() === n);
        const byFirst = students.filter((s) => s.display_name.toLowerCase().split(' ')[0] === n.split(' ')[0]);
        const matches = exact.length ? exact : byFirst;
        if (matches.length !== 1) {
          return reply(chatId, `I could not match "${name}" to exactly one student in ${cls.name}. Please use their full name, or leave names out to assign the whole class.`);
        }
        resolved.push(matches[0].id);
      }
      targetStudentIds = [...new Set(resolved)];
    }

    const payload = {
      title: parsed.title.trim(),
      instructions: parsed.instructions.trim(),
      dueAt: due.dueAt.toISOString(),
      targetStudentIds,
    };
    const draftId = D.createDraft(db, user.id, cls.id, payload, now());
    const targetText = targetStudentIds ? targetStudentIds.map((id) => students.find((s) => s.id === id).display_name).join(', ') : `whole class (${students.length} students)`;
    return reply(chatId,
      `Ready to assign in ${cls.name}:\n\n${payload.title}\n${payload.instructions}\n\nDue: ${formatLocal(due.dueAt, tz)}\nTo: ${targetText}`,
      {
        reply_markup: {
          inline_keyboard: [[
            { text: 'Confirm', callback_data: `confirm:${draftId}` },
            { text: 'Cancel', callback_data: `cancel:${draftId}` },
          ]],
        },
      });
  }

  // ---------- student ----------

  function openAssignmentsFor(studentId) {
    return db.prepare(`SELECT a.id, a.title, a.due_at, r.state FROM recipients r JOIN assignments a ON a.id = r.assignment_id
      WHERE r.student_id = ? AND a.status = 'assigned' AND r.state IN ('assigned','acknowledged','in_progress','blocked','needs_revision')
      ORDER BY a.due_at ASC`).all(studentId);
  }

  async function studentMessage(chatId, user, msg, text, updateId) {
    const key = `tg:${updateId}`;
    const attachment = msg.photo?.at(-1)?.file_id ?? msg.document?.file_id ?? null;
    const open = openAssignmentsFor(user.id);
    if (open.length === 0) return reply(chatId, 'You have no open work right now. Nice one.', OPEN_MENU(miniAppUrl));
    const target = open[0]; // most urgent open item, always named back to the student

    if (attachment) {
      try {
        const res = D.recordStudentAction(db, { telegramId: user.telegram_id, assignmentId: target.id, kind: 'submission', fileRef: attachment, idempotencyKey: key }, now());
        if (res.duplicate) return;
        return reply(chatId, `Received for "${target.title}". Your teacher will review it. You will get feedback here.`);
      } catch (err) { return reply(chatId, 'That did not go through. Please send it again.'); }
    }

    const m = /^(got it|ack|ok got it)$/i.exec(text);
    const stuck = /^(stuck|blocked)\s*:?\s*(.*)$/i.exec(text);
    const progress = /^(progress|working on it|done with part|started)$/i.exec(text);
    const submit = /^submit\s*:?\s*(.+)$/is.exec(text);

    let kind; let body = null;
    if (m) kind = 'ack';
    else if (stuck) { kind = 'blocked'; body = stuck[2] || 'Blocked, no reason given'; }
    else if (progress) kind = 'progress';
    else if (submit) { kind = 'submission'; body = submit[1].trim(); }
    else {
      // Free text: the model proposes an intent. Low confidence never changes state; it is treated as a question.
      const c = await llm.classifyStudentMessage(text);
      if (c.lowConfidence || c.intent === 'other' || c.intent === 'help') {
        kind = 'help'; body = text.slice(0, 500);
      } else {
        kind = c.intent; body = c.blocked_reason ?? null;
      }
    }

    const res = D.recordStudentAction(db, { telegramId: user.telegram_id, assignmentId: target.id, kind, body, idempotencyKey: key }, now());
    if (res.duplicate) return;
    const replies = {
      ack: `Thanks, noted for "${target.title}".`,
      progress: `Great, logged progress on "${target.title}".`,
      blocked: `Got it, your teacher will see that you are stuck on "${target.title}".`,
      help: `Passed to your teacher about "${target.title}".`,
      submission: `Received for "${target.title}". Feedback will come here.`,
    };
    return reply(chatId, replies[kind] ?? 'Logged.');
  }

  // ---------- buttons ----------

  async function onCallback(cq, updateId) {
    const from = cq.from;
    const user = D.userByTelegram(db, from.id);
    const [action, rawId] = (cq.data || '').split(':');
    const id = Number(rawId);
    if (!user) return api.answerCallback(cq.id, 'Please link your account first.');

    try {
      if (action === 'confirm') {
        const res = D.confirmDraft(db, user.id, id, now());
        if (!res.duplicate) await notifyAssignment(res.assignmentId);
        log(res.duplicate ? 'assignment_confirm_duplicate' : 'assignment_confirmed', { draftId: id, assignmentId: res.assignmentId });
        await api.answerCallback(cq.id, res.duplicate ? 'Already assigned.' : 'Assigned.');
        return;
      }
      if (action === 'cancel') {
        D.cancelDraft(db, user.id, id);
        return api.answerCallback(cq.id, 'Cancelled.');
      }
      if (action === 'ack' || action === 'stuck') {
        const res = D.recordStudentAction(db, {
          telegramId: from.id, assignmentId: id,
          kind: action === 'ack' ? 'ack' : 'blocked',
          body: action === 'stuck' ? 'Tapped "I am stuck"' : null,
          idempotencyKey: action === 'ack' ? `ack:${id}:${user.id}` : `tap:${updateId}`,
        }, now());
        return api.answerCallback(cq.id, action === 'ack' ? 'Thanks, noted.' : (res.duplicate ? 'Already noted.' : 'Your teacher will see this.'));
      }
      return api.answerCallback(cq.id, '');
    } catch (err) {
      log('callback_failed', { action, reason: err.code ?? 'error' });
      return api.answerCallback(cq.id, err.code === 'forbidden' || err.code === 'not_found' ? 'Not available.' : 'Something went wrong. Try again.');
    }
  }

  return { handleUpdate, notifyAssignment, notifyUpdate, sendFeedback };
}

export async function pollForever({ api, bot, db, signal }) {
  let offset = Number(db.prepare('SELECT COALESCE(MAX(update_id), 0) + 1 AS o FROM processed_updates').get().o);
  while (!signal?.aborted) {
    try {
      const updates = await api.getUpdates(offset);
      for (const u of updates) {
        await bot.handleUpdate(u);
        offset = u.update_id + 1;
      }
    } catch (err) {
      log('telegram_poll_error', { reason: err.message.slice(0, 120) });
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}
