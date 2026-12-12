// The LLM boundary. The model proposes structured output; code validates it and decides what happens.
// Rules, not the model, handle: dates, permissions, state transitions, quiet hours, who gets which reminder.
// Every model output passes a validator. Anything malformed, low-confidence, or failing is contained
// (asks a clarifying question, uses a template, or surfaces an error), and each failure is logged.
import { log } from './logger.js';

export const CONFIDENCE_THRESHOLD = 0.75;
const API_URL = 'https://api.anthropic.com/v1/messages';

export class ModelUnavailable extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const SYSTEM_BASE = `You are a structured-data extractor for a school homework tool. Reply with ONLY one JSON object,
no prose, no markdown fences. If you are not sure, set "confidence" low (0 to 1). Never invent students or dates.`;

// ----- validators: pure functions so they can be tested without the network -----

const DAY_RE = /^(today|tomorrow|in_days:\d{1,2}|weekday:(mon|tue|wed|thu|fri|sat|sun)[a-z]*|next_weekday:(mon|tue|wed|thu|fri|sat|sun)[a-z]*|date:\d{4}-\d{2}-\d{2})$/;
const TIME_RE = /^(\d{2}:\d{2}|morning|afternoon|evening|night|end_of_day)$/;

export function validateAssignmentOutput(o) {
  if (!o || typeof o !== 'object') return 'not_object';
  if (typeof o.confidence !== 'number' || o.confidence < 0 || o.confidence > 1) return 'bad_confidence';
  if (o.intent !== 'assign' && o.intent !== 'other') return 'bad_intent';
  if (o.intent === 'other') return null;
  if (typeof o.title !== 'string' || o.title.trim().length < 2 || o.title.length > 120) return 'bad_title';
  if (typeof o.instructions !== 'string' || o.instructions.trim().length < 2 || o.instructions.length > 1000) return 'bad_instructions';
  if (!o.due || typeof o.due.day !== 'string' || !DAY_RE.test(o.due.day)) return 'bad_due_day';
  if (o.due.time != null && !TIME_RE.test(o.due.time)) return 'bad_due_time';
  if (o.target_names != null && (!Array.isArray(o.target_names) || o.target_names.some((n) => typeof n !== 'string'))) return 'bad_targets';
  return null;
}

export function validateStudentOutput(o) {
  const intents = ['ack', 'progress', 'blocked', 'help', 'other'];
  if (!o || typeof o !== 'object') return 'not_object';
  if (typeof o.confidence !== 'number' || o.confidence < 0 || o.confidence > 1) return 'bad_confidence';
  if (!intents.includes(o.intent)) return 'bad_intent';
  if (o.blocked_reason != null && (typeof o.blocked_reason !== 'string' || o.blocked_reason.length > 200)) return 'bad_reason';
  return null;
}

export function validateReminderText(t) {
  if (typeof t !== 'string') return 'not_string';
  const s = t.trim();
  if (s.length < 5 || s.length > 280) return 'bad_length';
  if (/https?:\/\/|t\.me\//i.test(s)) return 'contains_link';
  return null;
}

// ----- client -----

export function createLLM({ apiKey = process.env.ANTHROPIC_API_KEY, model = process.env.LLM_MODEL || 'claude-haiku-5-5', fetchImpl = fetch } = {}) {
  async function complete(system, user, { maxTokens = 400 } = {}) {
    if (!apiKey) throw new ModelUnavailable('no_api_key');
    let res;
    try {
      res = await fetchImpl(API_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }] }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      throw new ModelUnavailable('network');
    }
    if (!res.ok) throw new ModelUnavailable(`http_${res.status}`);
    const body = await res.json();
    const text = (body.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('').trim();
    const json = text.match(/\{[\s\S]*\}/);
    if (!json) throw new ModelUnavailable('no_json');
    try {
      return JSON.parse(json[0]);
    } catch {
      throw new ModelUnavailable('bad_json');
    }
  }

  // Assignment creation: the model extracts; code resolves dates and student names later.
  async function parseAssignment(text, { today, classStudentNames = [] }) {
    const user = `Today (school time) is ${today}. Class students: ${JSON.stringify(classStudentNames)}.
Message from a teacher:
"""${text}"""
Return JSON: {"intent":"assign"|"other","title":string,"instructions":string,
"due":{"day":"today"|"tomorrow"|"in_days:N"|"weekday:fri"|"next_weekday:fri"|"date:YYYY-MM-DD","time":"HH:MM"|"morning"|"afternoon"|"evening"|"night"|"end_of_day"|null},
"target_names":[string] or null (null = whole class),"confidence":0-1}
Use the deadline words exactly as spoken ("tomorrow evening" -> day "tomorrow", time "evening"). Do not compute dates.`;
    return guarded('parse_assignment', () => complete(SYSTEM_BASE, user), validateAssignmentOutput, null);
  }

  // Progress interpretation for a student message. Low confidence never silently changes state.
  async function classifyStudentMessage(text) {
    const user = `A student sent this message to their homework bot:
"""${text}"""
Return JSON: {"intent":"ack"|"progress"|"blocked"|"help"|"other","blocked_reason":string|null,"confidence":0-1}
"ack" = they say they saw/received it. "progress" = they say they are working or finished a part.
"blocked" = they cannot continue (missing file, no phone space, do not understand). "help" = they ask a question.`;
    return guarded('classify_student', () => complete(SYSTEM_BASE, user), validateStudentOutput, { intent: 'other', confidence: 0, blocked_reason: null });
  }

  // Reminder wording. Falls back to a fixed template if the model fails or the output is bad.
  async function composeReminder({ kind, assignmentTitle, dueText, studentFirstName }) {
    const user = `Write ONE short friendly reminder (max 220 characters) for a 13-14 year old student. No links, no emoji spam.
Kind: ${kind}. Assignment: ${assignmentTitle}. Due: ${dueText}. Student first name: ${studentFirstName}.
Return JSON: {"text": string, "confidence": 1}`;
    const fallback = templateReminder(kind, assignmentTitle, dueText);
    const out = await guarded('compose_reminder', () => complete(SYSTEM_BASE, user, { maxTokens: 150 }),
      (o) => validateReminderText(o?.text), null);
    return out ? out.text.trim() : fallback;
  }

  // Teacher summary: rows in, short prose out. The deterministic list is always available underneath.
  async function summarizeAttention(items) {
    const user = `Summarise these homework attention items for a teacher in 3 short sentences. Do not add names not listed.
Items: ${JSON.stringify(items.slice(0, 30))}
Return JSON: {"text": string, "confidence": 1}`;
    return guarded('summarize', () => complete(SYSTEM_BASE, user, { maxTokens: 300 }),
      (o) => validateReminderText(o?.text), null);
  }

  // Wraps a model call: validate, contain failures, and log them. Returns the fallback when the model cannot help.
  async function guarded(name, call, validate, fallback) {
    try {
      const out = await call();
      const bad = validate(out);
      if (bad) {
        log('model_failure', { op: name, reason: `invalid_output:${bad}` });
        return fallback;
      }
      if (out.confidence != null && out.confidence < CONFIDENCE_THRESHOLD && name !== 'compose_reminder') {
        return { ...out, lowConfidence: true };
      }
      return out;
    } catch (err) {
      log('model_failure', { op: name, reason: err instanceof ModelUnavailable ? err.reason : 'unexpected' });
      return fallback;
    }
  }

  return { parseAssignment, classifyStudentMessage, composeReminder, summarizeAttention, enabled: !!apiKey };
}

export function templateReminder(kind, title, dueText) {
  switch (kind) {
    case 'due_soon': return `Reminder: "${title}" is due ${dueText}. Reply "done" or "stuck" if you need help.`;
    case 'overdue': return `"${title}" was due ${dueText}. Send your work or reply "stuck" and your teacher will help.`;
    case 'not_acknowledged': return `You have a new assignment: "${title}", due ${dueText}. Reply "got it" to confirm.`;
    case 'revision': return `Your teacher asked for changes on "${title}". Reply "progress" when you start, or send the updated work.`;
    default: return `Reminder about "${title}", due ${dueText}.`;
  }
}
