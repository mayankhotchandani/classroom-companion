# Classroom Companion

A Telegram bot and Mini App that helps a teacher assign work in plain language, follow up with students, collect submissions, and see who needs attention. Built for the Greenfield Public School pilot (Grade 8, sections 8A and 8B).

Status: deployed on Render and tested live with a teacher and a student on Telegram. Working end to end: invite linking, assignment creation (form), student replies (got it, stuck, submit), the teacher's attention list, deadline changes, cancellation, and feedback. The natural-language assignment path needs an Anthropic API key and is not enabled in the current deployment. 68 automated tests pass. See [Known limitations](#known-limitations).

## Contents

- [Architecture](#architecture)
- [Runbook](#runbook)
- [Access model](#access-model)
- [State model](#state-model)
- [Reminder policy](#reminder-policy)
- [Identity model](#identity-model)
- [LLM boundary](#llm-boundary)
- [Failure handling](#failure-handling)
- [Observability](#observability)
- [Tests and the live scenario](#tests-and-the-live-scenario)
- [Live deployment status](#live-deployment-status)
- [Known limitations](#known-limitations)
- [What we deliberately left out](#what-we-deliberately-left-out)
- [How AI tools were used](#how-ai-tools-were-used)
- [Repository layout](#repository-layout)

## Architecture

```mermaid
flowchart LR
  subgraph Telegram
    T[Teacher chat]
    S[Student chat]
    MA[Mini App<br/>web_app button]
  end
  subgraph Server["Node 22 process"]
    POLL[Bot poll loop<br/>getUpdates]
    BOT[telegram.js<br/>routing + buttons]
    API[server.js<br/>Mini App JSON API]
    AUTH[auth.js<br/>initData HMAC check]
    LLM[llm.js<br/>model boundary + validators]
    DOM[domain.js<br/>all rules and access checks]
    TIME[time.js<br/>deadlines, quiet hours]
    REM[reminders.js<br/>policy + dedupe]
    DB[(SQLite<br/>node:sqlite)]
  end
  T --> POLL
  S --> POLL
  POLL --> BOT
  BOT --> DOM
  BOT --> LLM
  MA --> API
  API --> AUTH
  API --> DOM
  DOM --> TIME
  DOM --> DB
  REM --> DOM
  REM --> LLM
  REM --> DB
  REM -->|sendMessage| T
  REM -->|sendMessage| S
  CRON[interval timer<br/>or POST /api/admin/remind] --> REM
```

Key choices:

- **One process, no external services except Telegram and the model API.** SQLite via Node's built-in `node:sqlite`, so there are no native build steps.
- **Long polling for the bot.** It works without a public webhook URL. The Mini App needs HTTPS, which a tunnel or any host provides.
- **All rules live in `src/domain.js`.** The bot and the HTTP API are thin translators. Neither touches SQL or decides permissions.

## Runbook

Hosted on Render with a Telegram webhook (`BOT_MODE=webhook`). Locally, the bot uses long polling unless `BOT_MODE=webhook` is set.

To deploy to GitHub and Render, see [docs/DEPLOY.md](docs/DEPLOY.md).

Requirements: Node.js 22.13 or newer, a Telegram bot token from @BotFather, an HTTPS URL for the Mini App, and optionally an Anthropic API key.

```bash
cp .env.example .env   # fill in BOT_TOKEN, MINI_APP_URL, ADMIN_TOKEN, ANTHROPIC_API_KEY
# No npm install needed: the project has zero runtime dependencies.
npm run seed -- --reset   # creates the pilot school and prints single-use invite codes
npm start              # serves the Mini App on PORT and starts the bot
```

Then in Telegram:

1. Set the Mini App URL for the bot in @BotFather (`/newapp` or the menu button) to `MINI_APP_URL`.
2. The teacher (Arjun) sends the bot `/start CC-XXXX-XXXX` using the code from `data/demo-codes.txt`.
3. Each student does the same with their code.
4. The teacher types, for example: `8B: Exercise 4.2 questions 1 to 8, due tomorrow evening`. The bot replies with a preview and Confirm/Cancel buttons.

Operations:

| Task | How |
|---|---|
| Run reminders now (demo) | `curl -X POST -H "x-admin-token: $ADMIN_TOKEN" http://localhost:3000/api/admin/remind` or `npm run remind -- --now` |
| Reminders on a schedule | Automatic every `REMIND_INTERVAL_MINUTES` (default 15). Restart-safe, see below. |
| Restart | Stop and `npm start` again. Pending reminders, drafts, and the Telegram offset resume from SQLite. |
| Reset demo data | `npm run seed -- --reset` (deletes the database file) |
| Rollback | Deploy the previous commit and restore the copy of `data/classroom.db` taken before the upgrade. There is no migration framework yet: the schema is created with `CREATE TABLE IF NOT EXISTS`, so an existing database created by an older version needs a manual `ALTER TABLE` before upgrading. The pilot starts with a new database, so this only matters after go-live. |
| Look for trouble | Grep the JSON logs for `model_failure`, `reminder_delivery_failed`, `update_failed`, `request_denied`. |

Local development without Telegram: set `DEV_AUTH=1` and open `http://localhost:3000/?dev=<telegram id>`. This is refused when `NODE_ENV=production`.

## Access model

Roles are data, not claims from the client:

| Role | Scope | Stored as |
|---|---|---|
| Coordinator | Whole school: class-level counts only, no submissions, no feedback text | `school_roles` |
| Teacher | Only the classes they are assigned to | `class_members` (role `teacher`) |
| Student | Only their own assignments, submissions, and feedback | `class_members` (role `student`) and `recipients` |

Rules enforced on the server, in `domain.js`:

- Every write checks the actor's role for the specific class or school. Denials are written to `audit_log`.
- A teacher can target only students who belong to that class. Targeting a student from another class returns `target_outside_class`.
- A student who is not a recipient gets the same `not_found` answer as a missing assignment, so students cannot probe other students' work.
- Students see only feedback addressed to them.
- Teachers can read only classes they teach. Kavya (8B only) gets `forbidden` for 8A.
- A person can be a teacher in one class and absent from another. Membership is per class.
- Invite codes never link an account to another school. The redemption returns `other_school`.
- Mini App requests are identified by Telegram's signed `initData` (see [Identity model](#identity-model)). The button visibility in the app is cosmetic; every API route checks again.

## State model

Each student has their own state for each assignment:

```
assigned ──ack──▶ acknowledged ──progress──▶ in_progress ◀──progress── blocked
    │                  │                          │  ▲                    ▲
    └──progress/blocked/submission────────────────┘  └──blocked──────────┘
                                                  │
                                              submission
                                                  ▼
                                              submitted ──feedback(revise)──▶ needs_revision ──submission──▶ submitted
                                                  │
                                           feedback(complete)
                                                  ▼
                                               completed (terminal: later messages are logged but do not reopen it)
```

- `overdue` is not stored. It is derived: an open state past the due time.
- `silent` (no activity for 48 hours on open work) and `not_linked` are derived for the attention list.
- An **assignment** has `assigned` or `cancelled`. Cancelling it moves every open student to a closed state for display and blocks further actions.
- **Corrections** (new deadline, instructions, title) create a `correction` event for each student, so the change is visible in their history and they are notified.

We deliberately kept a smaller model than the brief's full list. Drafts, scheduled, and in-review are not separate states; "submitted" plus the attention reasons cover the teacher's need.

## Reminder policy

Deterministic code decides who gets what. The model only writes the wording.

| Situation | Student gets | Teacher gets |
|---|---|---|
| Assigned, not acknowledged after 24 hours | "not_acknowledged", once per school day | nothing |
| Open, due within 24 hours | "due_soon", once per due date | nothing |
| Open, past due | "overdue", once per school day | nothing |
| Needs revision | "revision", once per school day | nothing |
| Blocked | **nothing** (no nagging a stuck student) | "blocked" alert, once per school day |
| Not linked to Telegram | nothing possible | "not_linked" alert, once per school day |

- **Quiet hours**: 21:00 to 07:00 school time (Asia/Kolkata). Nothing is sent in that window, including teacher alerts. The manual trigger can override this for the demo, and the override is logged.
- **Idempotency**: each reminder is claimed in the `reminders` table with a unique key (assignment, student, kind, day or due-date slot) before it is sent. Re-running the job, or restarting the process, never sends it again.
- **Delivery failure**: the claim is released, so the next run retries. Nothing is lost and nothing is double-sent.
- **Wording**: the model writes a short reminder. Output that is too long or contains a link is rejected, and a fixed template is used.

## Identity model

- **Linking**: a student or teacher redeems a single-use invite code by sending `/start CODE` to the bot. Codes are stored only as SHA-256 hashes, expire after 72 hours by default, and bind to one class and one role.
- **Pre-registered people**: the coordinator or teacher creates the person's record first (name only, as the school knows them). The code links the Telegram account to that record. A code issued for Priya cannot be used to create a different person, and a second use is rejected.
- **Names do not decide identity**: Telegram display names are stored as a fallback only. Students using a sibling's phone are handled by the code binding, not by the name.
- **Mini App**: the client sends Telegram's `initData`. The server recomputes the HMAC with the bot token, checks `auth_date` is within 24 hours, and resolves the user from the database. Forged or tampered data returns 401.
- **Unlinked people**: a message from an unknown Telegram account gets "send your invite code". The teacher sees a `not_linked` item for any student who has not linked.

## LLM boundary

| The model may | Deterministic code always |
|---|---|
| Extract title, instructions, target names, and a relative due phrase ("tomorrow", "evening") from a teacher message | Converts the phrase to a UTC time in school timezone; rejects deadlines in the past |
| Classify a student message as ack, progress, blocked, help, or other, with a confidence | Decides the state change; a low-confidence "blocked" is recorded as a question, not as a state change |
| Write reminder wording | Decides who gets it, when, and whether it is sent |
| Summarise teacher items (optional, with the list as fallback) | The attention list and every count are computed from rows |

Containment:

- Every model response is parsed as JSON and validated: intent, length, allowed date words, time formats, confidence range, no links in reminder text.
- Confidence below 0.75 is flagged `lowConfidence`. The bot then asks the teacher to restate the request, and it never creates an assignment from a low-confidence parse.
- Teacher target names must match exactly one student in that class. Otherwise the bot asks for the full name. Sana (8A) can never be matched in an 8B message.
- Student "stuck", "got it", "progress", and "submit" are recognised by explicit commands first, so the model is not needed for the common actions.
- A failed call returns a safe fallback (null, or the "other" intent). The failure is logged as `model_failure`.

Evaluating the language layer as the product grows: keep a labelled set of teacher messages and student replies, run `parseAssignment` and `classifyStudentMessage` against it on each prompt change, and track precision for "blocked" in particular, since a false "blocked" changes what the teacher sees. The validators are already unit-tested with malformed output.

## Failure handling

| Failure | Behaviour |
|---|---|
| Model down or no key | Teacher: "The assistant is unavailable right now." Nothing is created. Reminders use fixed templates. |
| Model returns garbage | Treated as unavailable; logged as `model_failure` with the reason, never the content. |
| Telegram API down during polling | Logged, back off 5 seconds, retry. The offset is not advanced past unprocessed updates. |
| Telegram send fails for one student | That message is skipped and logged. Other recipients still get theirs. |
| Reminder send fails | Claim released; retried on the next run. |
| Duplicate Telegram update (retry) | Ignored by `update_id`. |
| Double tap on Confirm | The draft is confirmed once; the second tap says "Already assigned". |
| Double tap on feedback send in the app | Same `Idempotency-Key` header and body within 60 seconds: not sent twice. |
| Unhandled exception in a bot update | Logged as `update_failed`; the user gets a safe message; the poll loop keeps running. |
| Process restart | Everything that matters is in SQLite. Reminders recompute from state and resume without duplicates. |
| Invalid or expired invite | Clear message; no account is created. |
| Wrong-context action (another student's assignment, another class) | Rejected with the same answer as "not found". Logged in `audit_log`. |

## Observability

Logs are one JSON object per line on stdout. Key events:

- `assignment_created`, `assignment_confirmed`, `assignment_corrected`, `assignment_cancelled`
- `submission_received`, `student_action`
- `reminder_sent`, `reminder_delivery_failed`, `reminder_run`
- `feedback_sent`, `feedback_delivered`
- `model_failure` (with the operation and reason)
- `request_denied` (with the route and reason)
- `update_failed`, `telegram_poll_error`

Tokens, invite codes, message bodies, and file references are never logged. The `audit_log` table records every denied write and every redemption.

## Tests and the live scenario

```bash
npm test     # 68 tests, no network, no real Telegram or model
```

The suite covers:

- **Time**: "tomorrow evening", "next Friday", explicit times, past-due rejection, quiet hours.
- **Access**: cross-class and cross-school denials, student privacy, coordinator scope, single-use and expired codes, pre-registered identity, audit of denials.
- **State and duplicates**: state transitions, repeated updates, double-tap confirm, cancelled drafts, corrections, feedback rules, attention reasons.
- **Reminders**: blocked students not nagged, unlinked students flagged to teachers, no double sends after restart, quiet hours, manual override, retry after delivery failure, template fallback.
- **Identity and model**: signed `initData` accepted, tampering and stale data rejected, dev header refused in production, malformed model output contained, low confidence flagged, outages handled.
- **Webhook** (`test/webhook.test.js`): requests without the secret token never reach the bot.
- **Form fallback** (`test/form.test.js`): a teacher can create an assignment for their class only, with a future due date.
- **Scenario** (`test/scenario.test.js`): the brief's live scenario in sixteen steps, through the real bot handlers and the real HTTP API, with only Telegram and the model replaced by recorders and scripts.

The live scenario, as run by the tests:

1. Aarav links with a code. Priya stays unlinked.
2. The teacher assigns "tomorrow evening", then changes the deadline over HTTP.
3. Aarav acknowledges, then says he is stuck. Priya stays silent.
4. The reminder job treats them differently: Aarav gets no nagging and the teacher gets a blocked alert. Priya gets a teacher alert that she is not on Telegram yet.
5. Aarav submits a photo. The teacher gives feedback, and the Mini App shows the final state.
6. Wrong-context actions are rejected: Kavya opening 8A, Aarav opening the teacher view, an unlinked phone, and no identity at all.

## Live deployment status

Tested on the live Render service with one teacher and two students on Telegram.

| Area | Status |
|---|---|
| Invite linking (teacher and student) | Working |
| Assignment creation | Working through the Mini App form. The natural-language path works in code but is not enabled, because there is no model API key |
| Student replies in chat (got it, progress, stuck, submit) | Working |
| Teacher attention list with reasons | Working |
| Deadline change, cancel | Working |
| Feedback to student (Mini App and Telegram) | Working after the student submits |
| Reminder job, manual trigger | Implemented and tested. Scheduled reminders were not observed over a full day on the live service |
| Webhook registration | Working (`webhook_registered` on each deploy) |

## Known limitations

- **Natural-language assignment creation is not enabled.** The code path (model extracts title, instructions, and deadline, then the bot asks for Confirm) is covered by tests with mocked model responses. The live run used the form fallback because there is no `ANTHROPIC_API_KEY`. Prompt quality on real messages is unmeasured.
- **Free hosting resets the database on every deploy.** Render's free disk is not persistent, so accounts, assignments, and states are lost on each deploy, and the seed recreates the demo school with new invite codes. A pilot needs a paid plan with a persistent disk.
- **Free hosting sleeps when idle.** The first request after a quiet period can take up to 50 seconds.
- **Network timeouts to Telegram happen occasionally on Render.** Some sends fail with `ETIMEDOUT`. The app retries three times and logs the error. The state change is saved even when the reply fails, so a student may not get a confirmation. A teacher sees the state in the app.
- **The Mini App layout was checked in Telegram on a phone, not across screen sizes.** Plain HTML and JavaScript with no build step.
- **Cancel and other destructive actions use two taps**, not a confirmation popup, because Telegram's in-app browser blocks `confirm()`.
- **Attachments go to one assignment.** A photo or file is attached to the most urgent open assignment, and the bot names which one. A student with several open items cannot choose.
- **Assigning to one student is bot-only.** The Mini App form assigns to the whole class.
- **Feedback is sent from the Mini App only.** Teachers cannot reply in chat.
- **Students act from the bot only.** The student view shows status and feedback but has no submit button.
- **One school timezone.** Times and reminder windows assume Asia/Kolkata. The schema stores a timezone per school, but the Mini App's date display is hard-coded to IST.
- **No voice notes, no "who is at risk" query, no file previews.** These were bonus items and are out of scope for this slice.
- **Coordinator onboarding.** A coordinator can be granted only by the seed script. The coordinator view has no invite flow.
- **Single process.** Polling (local) or the webhook (hosted) and the reminder timer run in one process. Two running copies with the same bot token conflict.
- **No rate limiting in the app.** Use a platform that provides it.

## What we deliberately left out

- Enterprise SSO, native mobile apps, payments, a school administration module, and multi-school scaling (out of scope in the brief).
- Automatic teacher onboarding or a teacher invite admin screen.
- Tables for grades, timetables, or multi-term history.
- A model-driven risk score. Attention reasons come from rules so a teacher can see exactly why a student is listed.
- Retries for failed Telegram sends beyond the reminder job's own retry.

## How AI tools were used

Claude Code wrote the first pass of the modules, tests, and documentation from the brief. The tests and the live deployment caught the problems below, and each was fixed:

- A nested-transaction bug in the domain layer (confirm called create, and both opened transactions). Fixed with savepoints.
- Wrong test expectations, for example that 06:59 IST is outside quiet hours. It is inside them. Corrected, and the rule was kept.
- Unlinked students were missing from the teacher's attention list, which is the exact "did not see it" problem from the brief. Added a "Not on Telegram yet" reason.
- A rejected invite code had no reply text, so the bot sent an empty message. Every rejection now has a reply.
- A syntax error in the Mini App script stopped the page from loading. Found by checking the file on its own.
- Long polling was dropped on Render. Replaced with a webhook, which only accepts the secret token.
- Cancel used a browser popup, which Telegram's in-app browser blocks. Replaced with a two-tap action.

Decisions the AI did not make, which we would defend in the interview: the split between the bot (quick actions) and the Mini App (review and feedback), that the model never sets deadlines or states, that a stuck student is not reminded, and that the form is a supported fallback when the model is unavailable.

## Repository layout

```
src/
  server.js      HTTP server, Mini App API, bot start, reminder timer
  telegram.js    Bot API client, update routing, buttons, idempotent updates
  domain.js      all rules: access checks, state transitions, drafts, views
  time.js        deadlines in school timezone, quiet hours
  llm.js         model client, validators, fallbacks
  reminders.js   reminder policy and dedupe
  auth.js        Telegram initData verification, dev-only identity
  db.js          schema (node:sqlite)
  logger.js      JSON logs, sensitive fields dropped
public/          Mini App (index.html, app.js, style.css)
scripts/         seed.js (pilot data + invite codes), remind.js (manual trigger)
test/            unit tests and the live scenario
docs/            PRD, implementation note, demo script
```
