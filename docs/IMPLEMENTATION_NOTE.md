# Implementation note

**Assumptions.** One school, one timezone (Asia/Kolkata). A family phone may be shared, so identity comes from a single-use invite code bound to a pre-registered person, not from a Telegram name.

**Domain and access.** Membership is per class, so a person can teach one class and not another. Coordinators see counts only. Every read and write goes through `domain.js`, which checks the actor's role for that class. Students get "not found" for other students' work. Denials are audited. The Mini App sends signed Telegram `initData`, which the server verifies.

**State model.** Each student has a state per assignment: assigned, acknowledged, in progress, blocked, submitted, needs revision, completed. Overdue, silent, and awaiting-review are derived, not stored. Completed is terminal. Corrections write a visible event per student.

**Reminder policy.** Rules, not the model, decide. Unacknowledged work after 24 hours gets a nudge. Work due within 24 hours gets one reminder per due date. Overdue and revision reminders go out once a day. Blocked students are not reminded; the teacher gets one alert. Unlinked students produce a teacher alert, not a message. Nothing is sent between 21:00 and 07:00 school time. Each reminder is claimed in the database before sending, so a restart or a re-run never duplicates it, and a failed send is retried.

**LLM boundary.** The model turns a teacher's message into a title, instructions, target names, and a phrase such as "tomorrow evening". Code converts the phrase to a time and rejects past deadlines. Explicit commands ("got it", "stuck: …") are handled without the model. For free text, low confidence never changes a state; it is recorded as a question. Model output is validated, and failures fall back to a safe answer. Reminder wording is model-written with a fixed template as fallback.

**Failures handled.** Model outage or malformed output. Telegram polling errors (back off, no skipped updates). Duplicate updates and double taps. Invalid, expired, or reused invite codes. Cross-class and cross-school actions. One bad update does not stop the loop.

**Verification.** 61 automated tests, no network. A 16-step version of the live scenario runs through the real bot handlers and HTTP API, with Telegram and the model replaced by recorders and scripts. The live Telegram and model paths are untested: the build environment could not reach Telegram and had no model key.

**Next.** Live runs with the pilot teachers' real messages, then a labelled evaluation set for the language layer. Student submit buttons and teacher replies in the app. Migrations and Postgres before a second school. Browser checks on small screens.
