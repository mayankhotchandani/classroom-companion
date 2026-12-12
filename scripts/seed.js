// Seeds the pilot school so the live scenario runs without manual database edits.
//   npm run seed            -> creates the pilot data (refuses to overwrite an existing school)
//   npm run seed -- --reset -> deletes the database file first, then seeds
// Prints single-use invite codes. They are also written to data/demo-codes.txt (git-ignored).
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../src/db.js';
import * as D from '../src/domain.js';

const dbPath = process.env.DATABASE_PATH || './data/classroom.db';
if (process.argv.includes('--reset') && dbPath !== ':memory:') {
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) if (fs.existsSync(f)) fs.rmSync(f);
  console.log(`Removed ${dbPath}`);
}

const db = openDatabase(dbPath);
if (db.prepare("SELECT 1 FROM schools WHERE name = 'Greenfield Public School'").get()) {
  console.log('Pilot school already exists. Run with --reset to start fresh.');
  process.exit(0);
}

const now = new Date();
const out = [];

const schoolId = D.createSchool(db, 'Greenfield Public School', 'Asia/Kolkata');
const meera = D.createUser(db, 'Meera Iyer (Coordinator)');
D.grantCoordinator(db, null, schoolId, meera); // bootstrap: the first coordinator is granted by the seed

// Classes. 8B is shared by two teachers. Sana moved from 8B to 8A last week, so only 8A is on her record.
const c8a = D.createClass(db, meera, schoolId, '8A');
const c8b = D.createClass(db, meera, schoolId, '8B');

// Staff are pre-registered by name; their invite codes link Telegram to those records.
const arjun = D.createUser(db, 'Arjun Rao (Maths)');
const kavya = D.createUser(db, 'Kavya Menon (English)');
db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'teacher')").run(arjun, c8b);
db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'teacher')").run(kavya, c8b);
db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'teacher')").run(arjun, c8a);

const aarav = D.createUser(db, 'Aarav Kumar');
const priya = D.createUser(db, 'Priya Nair');
const sana = D.createUser(db, 'Sana Qureshi');
db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'student')").run(aarav, c8b);
db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'student')").run(priya, c8b);
db.prepare("INSERT INTO class_members (user_id, class_id, role) VALUES (?, ?, 'student')").run(sana, c8a);

// Teacher invites are issued by the coordinator; student invites by the class teacher.
out.push(['Arjun Rao (Maths, 8A and 8B)', D.createInvite(db, meera, c8b, 'teacher', { now, targetUserId: arjun }).code]);
out.push(['Kavya Menon (English, 8B)', D.createInvite(db, meera, c8b, 'teacher', { now, targetUserId: kavya }).code]);
out.push(['Aarav Kumar (8B), will link now', D.createInvite(db, arjun, c8b, 'student', { now, targetUserId: aarav }).code]);
out.push(['Priya Nair (8B), stays unlinked for the demo', D.createInvite(db, arjun, c8b, 'student', { now, targetUserId: priya }).code]);

const lines = [
  'Greenfield Public School pilot seeded.',
  'Single-use invite codes (valid 72 hours):',
  ...out.map(([who, code]) => `  ${who.padEnd(44)} ${code}`),
  '',
  'Send the bot /start followed by the code, for example: /start CC-XXXX-XXXX',
];
console.log(lines.join('\n'));

if (dbPath !== ':memory:') {
  const file = path.join(path.dirname(dbPath), 'demo-codes.txt');
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  console.log(`Codes also written to ${file}`);
}
