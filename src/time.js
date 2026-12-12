// Deterministic time handling. The model only extracts a structured due-date spec such as
// { day: "tomorrow", time: "evening" }; this module turns it into a UTC instant in the school's timezone.
// The model never does date arithmetic.

export const NAMED_TIMES = {
  morning: [9, 0],
  afternoon: [14, 0],
  evening: [19, 0],
  night: [20, 30],       // stays before the 21:00 quiet-hours start
  end_of_day: [20, 0],
};

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

// Local calendar date (y, m, d) and weekday for "now" in a timezone.
export function localParts(instant, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short',
  });
  const p = Object.fromEntries(fmt.formatToParts(instant).map((x) => [x.type, x.value]));
  return {
    y: Number(p.year), m: Number(p.month), d: Number(p.day),
    hh: Number(p.hour), mm: Number(p.minute),
    weekday: p.weekday.slice(0, 3).toLowerCase(),
  };
}

// Convert a wall-clock time in a timezone to a UTC Date.
export function zonedToUtc(y, m, d, hh, mm, timeZone) {
  // Start from the naive UTC value, then correct by the zone offset at that instant (two passes handle DST edges).
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 2; i++) {
    const local = localParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(local.y, local.m - 1, local.d, local.hh, local.mm);
    guess += Date.UTC(y, m - 1, d, hh, mm) - asUtc;
  }
  return new Date(guess);
}

function addDays(y, m, d, n) {
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate() };
}

// spec: { day: "today"|"tomorrow"|"in_days:N"|"weekday:fri"|"next_weekday:fri"|"date:YYYY-MM-DD",
//         time: "HH:MM"|"morning"|"afternoon"|"evening"|"night"|"end_of_day"|null }
// Returns { dueAt: Date } or { error: string }.
export function resolveDue(spec, now, timeZone) {
  if (!spec || typeof spec.day !== 'string') return { error: 'missing_day' };
  const today = localParts(now, timeZone);
  let target;
  const day = spec.day.trim().toLowerCase();

  if (day === 'today') target = addDays(today.y, today.m, today.d, 0);
  else if (day === 'tomorrow') target = addDays(today.y, today.m, today.d, 1);
  else if (day.startsWith('in_days:')) {
    const n = Number(day.split(':')[1]);
    if (!Number.isInteger(n) || n < 0 || n > 60) return { error: 'bad_offset' };
    target = addDays(today.y, today.m, today.d, n);
  } else if (day.startsWith('weekday:') || day.startsWith('next_weekday:')) {
    const want = day.split(':')[1].slice(0, 3);
    if (!WEEKDAYS.includes(want)) return { error: 'bad_weekday' };
    const wantIdx = WEEKDAYS.indexOf(want);
    const todayIdx = WEEKDAYS.indexOf(today.weekday);
    // "friday" = next occurrence strictly after today; "next friday" skips to the week after that.
    let delta = (wantIdx - todayIdx + 7) % 7;
    if (delta === 0) delta = 7;
    if (day.startsWith('next_weekday:')) delta += 7;
    target = addDays(today.y, today.m, today.d, delta);
  } else if (day.startsWith('date:')) {
    const m = /^date:(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!m) return { error: 'bad_date' };
    target = { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
  } else return { error: 'unknown_day' };

  let hh = 23, mm = 59; // no time given: end of that day
  const time = spec.time;
  if (typeof time === 'string' && /^\d{2}:\d{2}$/.test(time)) {
    [hh, mm] = time.split(':').map(Number);
  } else if (time && NAMED_TIMES[time]) {
    [hh, mm] = NAMED_TIMES[time];
  }
  if (hh > 23 || mm > 59) return { error: 'bad_time' };

  const dueAt = zonedToUtc(target.y, target.m, target.d, hh, mm, timeZone);
  if (dueAt <= now) return { error: 'due_in_past' };
  return { dueAt };
}

export function formatLocal(instant, timeZone) {
  return new Intl.DateTimeFormat('en-IN', {
    timeZone, weekday: 'short', day: 'numeric', month: 'short',
    hour: 'numeric', minute: '2-digit', hour12: true,
  }).format(instant);
}

// True when `now` falls in the no-messages window (default 21:00 to 07:00 local time).
export function inQuietHours(now, timeZone, start = '21:00', end = '07:00') {
  const { hh, mm } = localParts(now, timeZone);
  const cur = hh * 60 + mm;
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  const s = sh * 60 + sm, e = eh * 60 + em;
  return s <= e ? cur >= s && cur < e : cur >= s || cur < e;
}
