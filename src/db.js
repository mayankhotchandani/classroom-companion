// SQLite persistence using Node's built-in node:sqlite (no native deps).
// Every table that records an action carries the actor and the assignment it belongs to,
// so submissions, progress, reminders and feedback stay traceable.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schools (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata'
);

-- One row per real person. telegram_id is set once the person links their Telegram account.
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  display_name TEXT NOT NULL,
  telegram_id INTEGER UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS classes (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  name TEXT NOT NULL,
  UNIQUE (school_id, name)
);

-- A coordinator has school-wide operational visibility (no teaching scope).
CREATE TABLE IF NOT EXISTS school_roles (
  user_id INTEGER NOT NULL REFERENCES users(id),
  school_id INTEGER NOT NULL REFERENCES schools(id),
  role TEXT NOT NULL CHECK (role IN ('coordinator')),
  PRIMARY KEY (user_id, school_id, role)
);

-- Teachers and students belong to classes. A teacher can share a class with another teacher,
-- and a person can be a teacher in one class and absent from another.
CREATE TABLE IF NOT EXISTS class_members (
  user_id INTEGER NOT NULL REFERENCES users(id),
  class_id INTEGER NOT NULL REFERENCES classes(id),
  role TEXT NOT NULL CHECK (role IN ('teacher', 'student')),
  PRIMARY KEY (user_id, class_id, role)
);

-- Invite codes are stored hashed. Single-use, expiring, and bound to one class and role.
CREATE TABLE IF NOT EXISTS invites (
  id INTEGER PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  class_id INTEGER NOT NULL REFERENCES classes(id),
  role TEXT NOT NULL CHECK (role IN ('teacher', 'student')),
  target_user_id INTEGER REFERENCES users(id),  -- pre-registered person this code is for (links Telegram to them)
  created_by INTEGER NOT NULL REFERENCES users(id),
  expires_at TEXT NOT NULL,
  used_by INTEGER REFERENCES users(id),
  used_at TEXT
);

CREATE TABLE IF NOT EXISTS assignments (
  id INTEGER PRIMARY KEY,
  school_id INTEGER NOT NULL REFERENCES schools(id),
  class_id INTEGER NOT NULL REFERENCES classes(id),
  created_by INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  instructions TEXT NOT NULL,
  due_at TEXT NOT NULL,              -- ISO-8601 UTC
  status TEXT NOT NULL CHECK (status IN ('assigned', 'cancelled')) DEFAULT 'assigned',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per student per assignment. This is the per-student state machine.
CREATE TABLE IF NOT EXISTS recipients (
  assignment_id INTEGER NOT NULL REFERENCES assignments(id),
  student_id INTEGER NOT NULL REFERENCES users(id),
  state TEXT NOT NULL CHECK (state IN (
    'assigned', 'acknowledged', 'in_progress', 'blocked',
    'submitted', 'needs_revision', 'completed'
  )) DEFAULT 'assigned',
  blocked_reason TEXT,
  last_activity_at TEXT,
  acknowledged_at TEXT,
  submitted_at TEXT,
  PRIMARY KEY (assignment_id, student_id)
);

-- Append-only log of everything a student or teacher did on an assignment.
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  assignment_id INTEGER NOT NULL REFERENCES assignments(id),
  student_id INTEGER REFERENCES users(id),
  actor_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL,                -- ack | progress | blocked | help | submission | feedback | correction
  body TEXT,
  file_ref TEXT,                     -- Telegram file_id for photos or documents
  idempotency_key TEXT UNIQUE,       -- stops Telegram retries and double taps from duplicating rows
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY,
  assignment_id INTEGER NOT NULL REFERENCES assignments(id),
  student_id INTEGER NOT NULL REFERENCES users(id),
  teacher_id INTEGER NOT NULL REFERENCES users(id),
  submission_event_id INTEGER REFERENCES events(id),
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Reminders are recorded once per (assignment, student, kind, slot). The unique key makes
-- re-running the job after a restart safe: it never sends the same reminder twice.
CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY,
  assignment_id INTEGER NOT NULL REFERENCES assignments(id),
  student_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  slot TEXT NOT NULL,
  text TEXT NOT NULL,
  sent_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (assignment_id, student_id, kind, slot)
);

-- A teacher's parsed assignment waits here until they tap Confirm. Confirming twice is a no-op.
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY,
  teacher_id INTEGER NOT NULL REFERENCES users(id),
  class_id INTEGER NOT NULL REFERENCES classes(id),
  payload TEXT NOT NULL,              -- JSON: title, instructions, dueAt, targetStudentIds
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'cancelled')) DEFAULT 'pending',
  assignment_id INTEGER REFERENCES assignments(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Telegram update ids we have already processed (webhook or polling retries).
CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  processed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Structured log of authorization decisions and key lifecycle events.
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  actor_id INTEGER,
  action TEXT NOT NULL,
  target TEXT,
  allowed INTEGER NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`;

export function openDatabase(file = process.env.DATABASE_PATH || './data/classroom.db') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}
