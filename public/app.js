// Mini App client. The browser shows what the server allows; the server enforces everything.
// All user-provided text is inserted with textContent (never innerHTML) to prevent injection.

const tg = window.Telegram?.WebApp;
tg?.ready?.();
tg?.expand?.();

const params = new URLSearchParams(location.search);
const devId = params.get('dev'); // local development only; the server ignores it unless DEV_AUTH=1

function headers(extra = {}) {
  const h = { 'content-type': 'application/json', ...extra };
  if (tg?.initData) h.authorization = `tma ${tg.initData}`;
  else if (devId) h['x-dev-telegram-id'] = devId;
  return h;
}

async function api(method, path, body, extra) {
  const res = await fetch(path, {
    method, headers: headers(extra),
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error || `HTTP ${res.status}`), { status: res.status, body: json });
  return json;
}

const $ = (sel) => document.querySelector(sel);
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'onclick') node.addEventListener('click', v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) node.append(c.nodeType ? c : document.createTextNode(String(c)));
  return node;
}

const STATE_LABEL = {
  assigned: 'Not seen', acknowledged: 'Seen', in_progress: 'In progress', blocked: 'Stuck',
  submitted: 'Submitted', needs_revision: 'Revise', completed: 'Done',
};
const REASON_LABEL = {
  overdue: 'Overdue', blocked: 'Stuck', awaiting_review: 'Awaiting review', asked_for_help: 'Asked for help', silent: 'Silent 48h+', not_linked: 'Not on Telegram yet',
};
const fmt = (iso) => new Date(iso).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

let me = null;
let teacherTab = 'attention';

function setView(...nodes) {
  const view = $('#view');
  view.replaceChildren(...nodes);
}

function showError(err) {
  const msg = err.status === 403 && err.body?.reason === 'not_linked'
    ? 'Your Telegram account is not linked yet. Send your invite code to the bot first.'
    : err.status === 401 ? 'Open this page from Telegram so we can confirm who you are.'
    : `Something went wrong (${err.message}).`;
  setView(el('div', { class: 'card err' }, msg));
}

function tabs(items, active, onPick) {
  const nav = $('#tabs');
  nav.hidden = items.length === 0;
  nav.replaceChildren(...items.map(([key, label]) =>
    el('button', { class: key === active ? 'active' : '', onclick: () => onPick(key) }, label)));
}

async function boot() {
  try {
    me = await api('GET', '/api/me');
  } catch (err) {
    $('#who').textContent = 'Classroom Companion';
    return showError(err);
  }
  const roles = me.roles;
  const isTeacher = roles.teacherClasses.length > 0;
  const isStudent = roles.studentClasses.length > 0;
  const isCoordinator = roles.coordinatorSchools.length > 0;
  $('#who').textContent = `${me.user.name}${isTeacher ? ' · Teacher' : ''}${isStudent ? ' · Student' : ''}${isCoordinator ? ' · Coordinator' : ''}`;

  if (isTeacher) {
    tabs([['attention', 'Needs attention'], ['classes', 'Classes']], teacherTab, (k) => { teacherTab = k; boot2(); });
    return boot2();
  }
  if (isStudent) { tabs([], '', () => {}); return studentView(); }
  if (isCoordinator) { tabs([], '', () => {}); return coordinatorView(roles.coordinatorSchools[0]); }
  setView(el('div', { class: 'card' }, 'No classes yet. Ask your teacher for an invite code.'));
}

async function boot2() {
  if (teacherTab === 'attention') return attentionView();
  return classesView();
}

// ---------- teacher ----------

async function attentionView() {
  try {
    const { items } = await api('GET', '/api/teacher/attention');
    if (items.length === 0) return setView(el('div', { class: 'card' }, 'Nothing needs attention right now.'));
    setView(el('h2', {}, `${items.length} need attention`), ...items.map((i) => el('div', { class: 'card' },
      el('div', { class: 'row' }, el('strong', {}, i.studentName), el('span', { class: 'muted' }, i.className)),
      el('div', {}, i.assignmentTitle, el('span', { class: 'muted' }, ` · due ${fmt(i.dueAt)}`)),
      el('div', { style: 'margin-top:6px' }, i.reasons.map((r) => el('span', { class: `pill ${r.code}` }, REASON_LABEL[r.code] || r.code))),
      i.reasons.find((r) => r.detail)?.detail ? el('div', { class: 'muted' }, `“${i.reasons.find((r) => r.detail).detail}”`) : null,
      el('div', { style: 'margin-top:8px' }, el('button', { class: 'btn', onclick: () => assignmentView(i.assignmentId) }, 'Open assignment')))));
  } catch (err) { showError(err); }
}

async function classesView() {
  setView(el('h2', {}, 'Your classes'), ...me.roles.teacherClasses.map((c) =>
    el('div', { class: 'card row' }, el('strong', {}, c.name), el('button', { class: 'btn', onclick: () => classView(c.id) }, 'Open'))));
}

async function classView(classId) {
  try {
    const d = await api('GET', `/api/teacher/classes/${classId}`);
    setView(
      el('h2', {}, d.className),
      el('div', { style: 'margin:8px 0' }, el('button', { class: 'btn primary', onclick: () => newAssignmentView(classId) }, '+ New assignment')),
      el('h2', {}, 'Assignments'),
      ...d.assignments.map((a) => el('div', { class: 'card' },
        el('div', { class: 'row' }, el('strong', {}, a.title), el('span', { class: 'muted' }, a.status === 'cancelled' ? 'Cancelled' : `due ${fmt(a.due_at)}`)),
        el('div', { class: 'muted' }, Object.entries(a.counts).map(([s, n]) => `${STATE_LABEL[s] || s}: ${n}`).join(' · ') || 'No recipients'),
        el('div', { style: 'margin-top:6px' }, el('button', { class: 'btn', onclick: () => assignmentView(a.id) }, 'Details')))),
      el('h2', {}, 'Recent activity'),
      el('div', { class: 'card' }, d.activity.length === 0 ? el('span', { class: 'muted' }, 'No activity yet.') : el('table', {},
        el('tbody', {}, d.activity.map((e) => el('tr', {}, el('td', {}, e.student_name || 'You'), el('td', {}, e.kind.replace('_', ' ')), el('td', { class: 'muted' }, fmt(e.created_at))))))),
    );
  } catch (err) { showError(err); }
}

async function assignmentView(assignmentId) {
  try {
    const a = await api('GET', `/api/teacher/assignments/${assignmentId}`);
    const subs = await api('GET', `/api/teacher/assignments/${assignmentId}/submissions`);
    const dueInput = el('input', { type: 'datetime-local' });
    const feedbackBox = el('textarea', { rows: 3, placeholder: 'Feedback for this student' });
    const verdict = el('select', {}, el('option', { value: 'complete' }, 'Complete'), el('option', { value: 'revise' }, 'Needs revision'));
    const studentSel = el('select', {}, a.recipients.map((r) => el('option', { value: r.student_id }, `${r.display_name} (${STATE_LABEL[r.state] || r.state})`)));
    const status = el('div', { class: 'muted' });

    const sendFeedback = async () => {
      status.textContent = 'Sending…';
      try {
        const idem = crypto.randomUUID();
        await api('POST', `/api/teacher/assignments/${assignmentId}/feedback`,
          { studentId: Number(studentSel.value), body: feedbackBox.value, verdict: verdict.value }, { 'idempotency-key': idem });
        status.textContent = 'Feedback sent.';
        feedbackBox.value = '';
      } catch (err) {
        const reason = err.body?.error;
        status.textContent = reason === 'nothing_submitted'
          ? 'Feedback is available after this student submits their work.'
          : reason === 'cancelled' ? 'This assignment was cancelled.'
          : `Could not send (${reason || err.message}).`;
      }
    };
    const saveDue = async () => {
      if (!dueInput.value) return;
      try {
        await api('POST', `/api/teacher/assignments/${assignmentId}/correct`, { dueAt: new Date(dueInput.value).toISOString() });
        status.textContent = 'Deadline updated. Students were told.';
      } catch (err) { status.textContent = `Could not update (${err.body?.error || err.message}).`; }
    };
    // Telegram's in-app browser blocks confirm() popups, so cancelling takes two taps instead.
    let cancelArmed = false;
    const cancelBtn = el('button', { class: 'btn danger' }, 'Cancel assignment');
    cancelBtn.addEventListener('click', async () => {
      if (!cancelArmed) {
        cancelArmed = true;
        cancelBtn.textContent = 'Tap again to cancel for everyone';
        return;
      }
      status.textContent = 'Cancelling…';
      try {
        await api('POST', `/api/teacher/assignments/${assignmentId}/cancel`);
        status.textContent = 'Cancelled. Students were told.';
        setTimeout(() => assignmentView(assignmentId), 800);
      } catch (err) {
        cancelArmed = false;
        cancelBtn.textContent = 'Cancel assignment';
        status.textContent = `Could not cancel (${err.body?.error || err.message}).`;
      }
    });

    setView(
      el('button', { class: 'btn', onclick: () => (teacherTab === 'attention' ? attentionView() : classesView()) }, '← Back'),
      el('h2', {}, a.title),
      el('div', { class: 'muted' }, `Due ${fmt(a.due_at)}${a.status === 'cancelled' ? ' · Cancelled' : ''}`),
      el('div', { class: 'card' }, el('h2', {}, 'Students'), el('table', {},
        el('tbody', {}, a.recipients.map((r) => el('tr', {},
          el('td', {}, r.display_name),
          el('td', {}, el('span', { class: `pill ${r.state === 'blocked' ? 'blocked' : r.state === 'completed' ? 'completed' : ''}` }, STATE_LABEL[r.state] || r.state)),
          el('td', { class: 'muted' }, r.blocked_reason || (r.last_activity_at ? `active ${fmt(r.last_activity_at)}` : ''))))))),
      el('div', { class: 'card' }, el('h2', {}, 'Submissions'),
        subs.items.length === 0 ? el('div', { class: 'muted' }, 'No submissions yet.') : subs.items.map(submissionCard)),
      el('div', { class: 'card' }, el('h2', {}, 'Feedback'),
        el('label', {}, 'Student'), studentSel,
        el('label', {}, 'Verdict'), verdict,
        el('label', {}, 'Message'), feedbackBox,
        el('div', { style: 'margin-top:8px' }, el('button', { class: 'btn primary', onclick: sendFeedback }, 'Send feedback')),
        status),
      el('div', { class: 'card' }, el('h2', {}, 'Change deadline'),
        el('label', {}, 'New due date and time (school time)'), dueInput,
        el('div', { style: 'margin-top:8px' }, el('button', { class: 'btn', onclick: saveDue }, 'Update deadline')),
        el('div', { style: 'margin-top:12px' }, cancelBtn)),
    );
  } catch (err) { showError(err); }
}

// One student's submission: the text they sent, and any photo or file (loaded with the teacher's identity).
function submissionCard(s) {
  const box = el('div', { class: 'card' },
    el('div', { class: 'row' }, el('strong', {}, s.student_name), el('span', { class: 'muted' }, fmt(s.created_at))),
    s.body ? el('p', { style: 'white-space:pre-wrap' }, s.body) : null,
    s.file_ref ? el('div', { class: 'muted' }, 'Loading attachment…') : null);
  if (s.file_ref) loadAttachment(s.id, box);
  return box;
}

async function loadAttachment(eventId, box) {
  const placeholder = box.lastChild;
  try {
    // Give up after 20 seconds, so a stuck download shows a message instead of loading forever.
    const res = await fetch(`/api/teacher/submissions/${eventId}/file`, {
      headers: headers(), signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(String(res.status));
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const node = blob.type.startsWith('image/')
      ? el('img', { src: url, alt: 'Submitted photo', style: 'max-width:100%;border-radius:8px' })
      : el('a', { href: url, download: 'submission' }, 'Open submitted file');
    placeholder.replaceWith(node);
  } catch (err) {
    placeholder.textContent = 'Attachment could not be loaded. Check your connection and reopen the assignment to try again.';
  }
}

// Form fallback for creating an assignment. Works without the AI assistant.
async function newAssignmentView(classId) {
  const title = el('input', { type: 'text', maxlength: 120, placeholder: 'e.g. Exercise 4.2' });
  const instructions = el('textarea', { rows: 4, maxlength: 1000, placeholder: 'e.g. Questions 1 to 8' });
  const due = el('input', { type: 'datetime-local' });
  const status = el('div', { class: 'muted' });
  const submit = async () => {
    if (!title.value.trim() || !instructions.value.trim() || !due.value) {
      status.textContent = 'Please fill in the title, instructions, and due date.';
      return;
    }
    status.textContent = 'Assigning…';
    try {
      const out = await api('POST', `/api/teacher/classes/${classId}/assignments`, {
        title: title.value.trim(),
        instructions: instructions.value.trim(),
        dueAt: new Date(due.value).toISOString(),
      });
      status.textContent = `Assigned to ${out.recipients} student(s). ${out.notified} notified on Telegram.`;
      setTimeout(() => classView(classId), 1200);
    } catch (err) {
      const reason = err.body?.error;
      status.textContent = reason === 'due_in_past' ? 'The due date must be in the future.'
        : reason === 'bad_fields' ? 'Title or instructions are too long or empty.'
        : `Could not assign (${reason || err.message}).`;
    }
  };
  setView(
    el('button', { class: 'btn', onclick: () => classView(classId) }, '← Back'),
    el('h2', {}, 'New assignment'),
    el('div', { class: 'card' },
      el('label', {}, 'Title'), title,
      el('label', {}, 'Instructions'), instructions,
      el('label', {}, 'Due date and time (school time)'), due,
      el('label', {}, 'Students: the whole class'),
      el('div', { style: 'margin-top:12px' }, el('button', { class: 'btn primary', onclick: submit }, 'Assign')),
      status),
  );
}

// ---------- student ----------

async function studentView() {
  try {
    const { items } = await api('GET', '/api/student/assignments');
    if (items.length === 0) return setView(el('div', { class: 'card' }, 'No work assigned yet.'));
    setView(el('h2', {}, 'My work'), ...items.map((a) => el('div', { class: 'card' },
      el('div', { class: 'row' }, el('strong', {}, a.title), el('span', { class: 'pill' }, STATE_LABEL[a.state] || a.state)),
      el('div', { class: 'muted' }, `${a.class_name} · due ${fmt(a.due_at)}`),
      a.status === 'cancelled' ? el('div', { class: 'err' }, 'Cancelled by your teacher') : null,
      el('details', {}, el('summary', {}, 'Instructions'), el('p', {}, a.instructions)),
      a.feedback.length ? el('div', { class: 'card' }, el('strong', {}, 'Feedback'), a.feedback.map((f) => el('p', {}, f.body, el('br'), el('span', { class: 'muted' }, fmt(f.created_at))))) : null)));
  } catch (err) { showError(err); }
}

// ---------- coordinator ----------

async function coordinatorView(school) {
  try {
    const { classes } = await api('GET', `/api/coordinator/schools/${school.id}/overview`);
    setView(el('h2', {}, school.name), el('div', { class: 'card' }, el('table', {},
      el('thead', {}, el('tr', {}, el('th', {}, 'Class'), el('th', {}, 'Open'), el('th', {}, 'Attention'), el('th', {}, 'Overdue'), el('th', {}, 'Stuck'))),
      el('tbody', {}, classes.map((c) => el('tr', {}, el('td', {}, c.className), el('td', {}, c.openAssignments), el('td', {}, c.needsAttention), el('td', {}, c.overdue), el('td', {}, c.blocked)))))));
  } catch (err) { showError(err); }
}

boot();
