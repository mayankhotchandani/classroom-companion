// HTTP server: serves the Mini App and its JSON API, runs the bot poll loop, and schedules reminders.
// Every API route resolves the caller from signed Telegram identity, then asks the domain layer for a scoped answer.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import * as D from './domain.js';
import { createLLM } from './llm.js';
import { BotAPI, createBot, pollForever } from './telegram.js';
import { runReminders } from './reminders.js';
import { verifyInitData, devIdentity } from './auth.js';
import { log } from './logger.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(here, '..', 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };

export function createApp({ db, llm, api, bot, botToken, adminToken, webhookSecret = '', now = () => new Date() }) {
  const timezoneFor = (schoolId) => db.prepare('SELECT timezone FROM schools WHERE id = ?').get(schoolId)?.timezone ?? 'Asia/Kolkata';

  function resolveUser(req) {
    const auth = req.headers.authorization || '';
    let ident = null;
    if (auth.startsWith('tma ')) ident = verifyInitData(auth.slice(4), botToken, Math.floor(now() / 1000));
    if (!ident) ident = devIdentity(req.headers['x-dev-telegram-id']);
    if (!ident) return { error: 401 };
    const user = D.userByTelegram(db, ident.telegramId);
    if (!user) return { error: 403, reason: 'not_linked' };
    return { user };
  }

  function roles(userId) {
    return {
      teacherClasses: db.prepare(`SELECT c.id, c.name FROM class_members cm JOIN classes c ON c.id = cm.class_id
        WHERE cm.user_id = ? AND cm.role = 'teacher' ORDER BY c.name`).all(userId),
      studentClasses: db.prepare(`SELECT c.id, c.name FROM class_members cm JOIN classes c ON c.id = cm.class_id
        WHERE cm.user_id = ? AND cm.role = 'student' ORDER BY c.name`).all(userId),
      coordinatorSchools: db.prepare('SELECT s.id, s.name FROM school_roles sr JOIN schools s ON s.id = sr.school_id WHERE sr.user_id = ?').all(userId),
    };
  }

  function sendJson(res, status, body) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  }

  const DOMAIN_STATUS = { forbidden: 403, not_found: 404, bad_verdict: 400 };

  async function readBody(req) {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 64 * 1024) throw Object.assign(new Error('too_large'), { status: 413 });
    }
    try { return raw ? JSON.parse(raw) : {}; } catch { throw Object.assign(new Error('bad_json'), { status: 400 }); }
  }

  async function handleApi(req, res, url) {
    // Telegram webhook: Telegram POSTs each update here. Only requests carrying our secret are accepted.
    if (url.pathname === '/telegram/webhook' && req.method === 'POST') {
      const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
      const ok = webhookSecret && got.length === webhookSecret.length
        && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(webhookSecret));
      if (!ok) return sendJson(res, 401, { error: 'unauthorized' });
      const update = await readBody(req);
      await bot.handleUpdate(update);
      res.writeHead(200);
      return res.end('ok');
    }

    if (url.pathname === '/api/admin/remind' && req.method === 'POST') {
      if (!adminToken || req.headers['x-admin-token'] !== adminToken) return sendJson(res, 401, { error: 'unauthorized' });
      const body = await readBody(req);
      const r = await runReminders(db, {
        llm, now: now(), manual: true,
        sendToTelegram: (chatId, text) => api.sendMessage(chatId, text),
      });
      return sendJson(res, 200, r);
    }

    const { user, error, reason } = resolveUser(req);
    if (error) return sendJson(res, error, { error: error === 401 ? 'unauthenticated' : 'not_linked', reason });

    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    const route = `${req.method} ${parts.slice(1).map((p, i, arr) => (/^\d+$/.test(p) ? ':id' : p)).join('/')}`;

    try {
      if (route === 'GET me') return sendJson(res, 200, { user: { id: user.id, name: user.display_name }, roles: roles(user.id) });

      if (route === 'GET student/assignments') return sendJson(res, 200, { items: D.studentAssignments(db, user.id) });

      if (route === 'GET teacher/attention') {
        return sendJson(res, 200, { items: D.attentionItems(db, user.id, now()) });
      }

      // Form fallback: create an assignment without the model. Same rules as the bot's Confirm step.
      if (route === 'POST teacher/classes/:id/assignments') {
        const body = await readBody(req);
        const classId = Number(parts[3]);
        const title = String(body.title ?? '').trim();
        const instructions = String(body.instructions ?? '').trim();
        const dueAt = new Date(body.dueAt);
        if (!title || title.length > 120 || !instructions || instructions.length > 1000) {
          return sendJson(res, 400, { error: 'bad_fields' });
        }
        if (Number.isNaN(dueAt.getTime())) return sendJson(res, 400, { error: 'bad_due' });
        const targets = Array.isArray(body.targetStudentIds) ? body.targetStudentIds.map(Number) : null;
        const out = D.createAssignment(db, user.id, classId, { title, instructions, dueAt, targetStudentIds: targets }, now());
        const sent = await bot.notifyAssignment(out.assignmentId);
        return sendJson(res, 200, { assignmentId: out.assignmentId, recipients: out.recipients, notified: sent });
      }

      if (route === 'GET teacher/classes/:id') {
        const classId = Number(parts[3]);
        return sendJson(res, 200, D.teacherClassView(db, user.id, classId));
      }

      if (route === 'GET teacher/assignments/:id/submissions') {
        return sendJson(res, 200, { items: D.teacherSubmissions(db, user.id, Number(parts[3])) });
      }

      // Attachment for a submission (photo or file). Telegram file ids are turned into downloads here,
      // so the bot token never reaches the browser, and only teachers of that class get the file.
      if (route === 'GET teacher/submissions/:id/file') {
        const e = D.submissionForTeacher(db, user.id, Number(parts[3]));
        if (!e.file_ref) return sendJson(res, 404, { error: 'no_file' });
        // Short timeouts and no retries: a slow Telegram connection should fail fast with a clear message.
        try {
          const meta = await fetch(`https://api.telegram.org/bot${botToken}/getFile`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ file_id: e.file_ref }),
            signal: AbortSignal.timeout(12_000),
          }).then((r) => r.json());
          if (!meta.ok) throw new Error(`getFile: ${meta.description || 'failed'}`);
          const upstream = await fetch(`https://api.telegram.org/file/bot${botToken}/${meta.result.file_path}`, {
            signal: AbortSignal.timeout(12_000),
          });
          if (!upstream.ok) throw new Error(`download: HTTP ${upstream.status}`);
          const bytes = Buffer.from(await upstream.arrayBuffer());
          res.writeHead(200, {
            'content-type': upstream.headers.get('content-type') || 'application/octet-stream',
            'cache-control': 'private, no-store',
          });
          return res.end(bytes);
        } catch (err) {
          log('attachment_failed', { submissionId: e.id, reason: String(err.cause?.code || err.message).slice(0, 120) });
          return sendJson(res, 502, { error: 'file_unavailable' });
        }
      }

      if (route === 'GET teacher/assignments/:id') {
        return sendJson(res, 200, D.teacherAssignmentDetail(db, user.id, Number(parts[3])));
      }

      if (route === 'POST teacher/assignments/:id/feedback') {
        const body = await readBody(req);
        const assignmentId = Number(parts[3]);
        const idemKey = req.headers['idempotency-key'] || null;
        const res2 = D.sendFeedback(db, user.id, assignmentId, Number(body.studentId),
          { body: String(body.body ?? ''), verdict: body.verdict, idempotencyKey: idemKey }, now());
        if (!res2.duplicate) await bot.sendFeedback(Number(body.studentId), assignmentId, String(body.body).trim(), body.verdict);
        return sendJson(res, 200, res2);
      }

      if (route === 'POST teacher/assignments/:id/correct') {
        const body = await readBody(req);
        const assignmentId = Number(parts[3]);
        const out = D.correctAssignment(db, user.id, assignmentId, {
          title: body.title || null, instructions: body.instructions || null,
          dueAt: body.dueAt ? new Date(body.dueAt) : null,
        }, now());
        await bot.notifyUpdate(out.notifyStudentIds, assignmentId, `Update to "${D.assignmentOf(db, assignmentId).title}": ${out.changes.join(', ')}. Open the Classroom app for details.`);
        return sendJson(res, 200, { ok: true, changes: out.changes });
      }

      if (route === 'POST teacher/assignments/:id/cancel') {
        const assignmentId = Number(parts[3]);
        const out = D.cancelAssignment(db, user.id, assignmentId, now());
        await bot.notifyUpdate(out.notifyStudentIds, assignmentId, `"${D.assignmentOf(db, assignmentId).title}" has been cancelled by your teacher.`);
        return sendJson(res, 200, { ok: true });
      }

      if (route === 'GET coordinator/schools/:id/overview') {
        return sendJson(res, 200, { classes: D.coordinatorOverview(db, user.id, Number(parts[3]), now()) });
      }

      return sendJson(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof D.DomainError) {
        log('request_denied', { route, code: err.code });
        return sendJson(res, DOMAIN_STATUS[err.code] ?? 400, { error: err.code });
      }
      if (err.status) return sendJson(res, err.status, { error: err.message });
      log('request_failed', { route, reason: err.message?.slice(0, 80) });
      return sendJson(res, 500, { error: 'internal' });
    }
  }

  function serveStatic(res, pathname) {
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    const full = path.normalize(path.join(PUBLIC, file));
    if (!full.startsWith(PUBLIC + path.sep) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404); return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(full).pipe(res);
  }

  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const isApi = url.pathname.startsWith('/api/') || url.pathname === '/telegram/webhook';
    const p = isApi ? handleApi(req, res, url) : Promise.resolve(serveStatic(res, url.pathname));
    p.catch((err) => { log('request_failed', { reason: 'unhandled' }); if (!res.headersSent) sendJson(res, 500, { error: 'internal' }); });
  });
}

// ---------- process entry point ----------

async function main() {
  const db = openDatabase();
  const botToken = process.env.BOT_TOKEN || '';
  const llm = createLLM();
  const api = new BotAPI(botToken || 'missing');
  const miniAppUrl = process.env.MINI_APP_URL || 'http://localhost:3000';
  const bot = createBot({ db, llm, api, miniAppUrl, timezoneFor: (sid) => db.prepare('SELECT timezone FROM schools WHERE id = ?').get(sid)?.timezone ?? 'Asia/Kolkata' });

  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET || '';
  const publicUrl = (process.env.MINI_APP_URL || '').replace(/\/$/, '');
  const app = createApp({ db, llm, api, bot, botToken, webhookSecret, adminToken: process.env.ADMIN_TOKEN || '' });
  const port = Number(process.env.PORT || 3000);
  app.listen(port, () => log('server_started', { port, llm: llm.enabled ? 'anthropic' : 'unavailable', bot: !!botToken }));

  if (botToken && process.env.BOT_DISABLED !== '1') {
    if (process.env.BOT_MODE === 'webhook') {
      // Hosted mode: Telegram pushes updates to us. Needs a public https URL and a secret.
      if (!publicUrl.startsWith('https://') || webhookSecret.length < 16) {
        log('webhook_not_configured', { reason: 'need MINI_APP_URL (https) and TELEGRAM_WEBHOOK_SECRET (16+ chars)' });
      } else {
        try {
          await api.call('setWebhook', {
            url: `${publicUrl}/telegram/webhook`,
            secret_token: webhookSecret,
            allowed_updates: ['message', 'callback_query'],
          });
          log('webhook_registered', { url: `${publicUrl}/telegram/webhook` });
        } catch (err) {
          log('webhook_register_failed', { reason: err.message.slice(0, 120) });
        }
      }
    } else {
      const ac = new AbortController();
      pollForever({ api, bot, db, signal: ac.signal });
      log('bot_polling_started');
    }
  }

  const minutes = Number(process.env.REMIND_INTERVAL_MINUTES || 15);
  setInterval(() => {
    runReminders(db, { llm, sendToTelegram: (chatId, text) => api.sendMessage(chatId, text) })
      .then((r) => log('reminder_run', r))
      .catch((err) => log('reminder_run_failed', { reason: err.message?.slice(0, 80) }));
  }, minutes * 60_000).unref();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
