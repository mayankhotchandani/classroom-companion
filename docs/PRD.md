# PRD: Classroom Companion (pilot)

**Pilot:** Greenfield Public School, Hyderabad. Grade 8, sections 8A and 8B, 62 students, six subject teachers.

## Target user

- **Primary:** Subject teachers who post homework and follow up with students, mostly from phones between classes.
- **Secondary:** Meera, the coordinator, who needs to see which classes are falling behind.
- **Also affected:** 13–14 year old students, many on a shared family phone, and their parents.

## Problem

Homework lives in WhatsApp groups. Teachers cannot tell "did not see it" from "did not do it". Students get vague updates and cannot find their own deadlines. Coordinators have no view of which classes are behind until something goes wrong. Two teachers assign to the same class on the same night and overwhelm students. Students who move sections leave old work behind.

**Core insight from the input pack:** the teacher's real question each morning is "who do I talk to today?", not "what did everyone say?" The product should answer that question. Chat history is the wrong surface for it.

## Success metrics

| Metric | Target for the pilot (6 weeks) | How we measure it |
|---|---|---|
| Teachers who open the attention list at least 3 days a week | 70% | Mini App open events per teacher |
| Assignments where every linked student has a recorded state within 48 hours | 80% | State rows vs. recipients |
| Teacher time spent answering "did you get it?" questions | Down by half from baseline | Teacher survey, weekly |
| Students linked to Telegram before the first assignment | 90% of 8B | Linking records |
| Reminder messages sent to a blocked student | 0 | Logs: `reminder_sent` by kind |
| Wrong-context access attempts succeeding | 0 | `audit_log` with `allowed = 1` for denied actions |

## MVP cut

In scope:

1. Invite-code onboarding for teachers and students, bound to a class.
2. Natural-language assignment creation with relative deadlines and a Confirm step.
3. Student actions in chat: got it, progress, stuck (with a reason), submit (photo, file, or text).
4. Mini App for teachers: attention list with reasons, per-class view, assignment detail, feedback, deadline changes, cancel.
5. Mini App for students: own work, state, deadlines, feedback history.
6. Reminder job with a fixed policy and a manual trigger for the demo.
7. Coordinator's school-level class summary (counts only).

Week-one "great" feature: the **attention list**. A teacher opens it each morning and sees exactly who is stuck, overdue, silent, not on Telegram yet, or waiting for review, with the reason in one line.

## Non-goals

- Replacing the school's grading system or report cards.
- Voice notes, file previews, "who is at risk this week?" natural-language queries (bonus items, after the pilot).
- Student-to-student visibility of any kind.
- Parent accounts. Parents hear about work through their child or the teacher.
- SSO, native apps, payments, school administration, multi-school scale.
- Automatic grading or model-decided risk scores.

## Plan

**Week 1 (pilot setup):** Load 8A and 8B with real rosters. Link all teachers and students using invite codes. Run two real assignments through the bot with one teacher. Fix the top three confusions from the teacher's own messages.

**Week 4 (expansion):** All six subject teachers in both sections. Attention list used every morning. Replace the fixed reminder templates with a reviewed set of model-written variants. Add a student "submit" button in the Mini App. Add a "not on Telegram" help flow for the family-phone case (a shared device needs a per-student code, not a per-phone one).

**Week 12 (second school):** Multi-school coordinator view. Move from SQLite to Postgres with migrations. Labelled evaluation set for the language layer, run on every prompt change. Teacher-to-student replies from the Mini App. Decide, from pilot data, whether the attention list should suggest a message to send.
