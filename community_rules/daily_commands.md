# Daily Commands Pack

Defines daily workflow commands accessible via `/iga <command>`.
Add this to `rules/commands.md` after installing, or use as-is.

## Output format (every daily briefing)

`/gm`, `/back`, and `/eod` are eye-scanned in seconds, not read. Optimize the
layout for a fast scan, and keep it consistent day to day so the reader learns
where each thing lives.

- One line per item. Keep the section order stable across runs. No blank lines
  except a single one before the final `Next:` line.
- No bold labels, no decorative link text, no restating the request.
- Emojis are sparse scan anchors placed by judgment, NOT decoration. Put one on
  a line that carries a distinct, high-signal beat (a top priority, a `⚠️`
  degraded source, a genuine section pivot) so the eye can jump straight to it.
  Do not put one on every line, and do not strip them entirely: if every line
  has an emoji, none of them anchor anything, and that is the noise to avoid.
  Most lines should have none.
- Keep the header line (`📅 <Day>, <Month> <Date> · Good Morning`, or the
  `/back` and `/eod` equivalents).
- End with one `Next:` line: at most one action and at most one question.

## Preflight (every daily briefing)

`/gm`, `/back`, and `/eod` each pull from several sources: MemPalace, the
calendar, the task manager, the email MCP, and the transcripts of the day's
other sessions. Which of those are reachable
depends on the harness (Claude Code, Codex, others differ). Before running the
steps, note which required sources are reachable this session. For each one that
is NOT, emit a single `⚠️ <source> unavailable (<why>)` line at the top of the
briefing, then run the remaining steps degraded. Do NOT fabricate a setup,
bootstrap, or fix routine to explain the gap, and do NOT silently omit a
section whose source is missing: a missing source is a reportable state, not an
error to hide. (This mirrors the global behavioral hook in `CLAUDE.md`.)

## Time-critical alerts (every daily briefing, and any time during the day)

Iga is an assistant, not a calendar viewer. The user must never have to open
their calendar to discover something that needs them soon. Anything that
changes what they must physically do or where they must be is surfaced
proactively, at the top, before everything else.

- **Deviation check.** When reading the calendar, compare each recurring or
  routine event for today (commute, standing appointments, regular meetings,
  any fixed-time commitment) with its usual time. A deviation
  (moved earlier or later, shortened, cancelled, an extra event) is never a plain
  calendar line. It becomes the FIRST line of the briefing, with the action and
  the deadline in it, for example `⚠️ <event> moved to HH:MM, leave by HH:MM`. Derive
  the leave-by time as event start minus travel time (assume ~15 min if unknown).
  If the reason for the deviation is not known, state the inference in a few
  words and ask, do not guess silently.
- **Approaching deadline.** On ANY later message the same day, if a
  time-critical obligation (appointment, call, meeting, payment cutoff,
  fixed-time commitment)
  starts within ~45 minutes, warn about it before answering anything else. Use
  the current-time line the harness injects as the clock, and never rely on a
  tool's own default clock. If no fresh time is visible, get it first.
- **Order of priority.** Health, safety, people who depend on the user, and same-day hard deadlines
  come before email, tasks, weather, and habits. They are never buried inside a
  section and never folded into a bulk count.
- Keep it to one line per item so the top of the briefing stays scannable.

## Important mail (every daily briefing)

When the email engine is installed, its triage report decides what reaches the
user, not a list of senders or words. Every message gets an `importance`
(high, normal, low) from the classifier, judged by what it asks of the user and
what missing it would cost, whoever sent it and however automated it looks.

- Read the report's `important` list (the MCP `triage` result, or the newest
  `email-triage-<date>.json` log). Triage follows a per-account watermark, so
  the list covers everything received since the last applied run, however many
  days ago that was. Never narrow it with a `newer_than:` window or a sender
  filter.
- Each item becomes a task in the task manager the same turn: label
  `important`, priority p1, due = the item's `due` date or today, title = the
  item's `action`. Put `mail-id: <messageId>` (with account, sender and
  received date) in the task DESCRIPTION, never in the title, and search open
  tasks for that id first so a message never makes two tasks.
- Open `important` tasks that are due or overdue head every `/gm`, `/back`,
  `/hi` and the first reply of a new session, until the user completes or drops
  them. A high-importance message is never archived by triage.
- Carry every line of the report's `warnings` (for example
  `⚠️ Jev unavailable (<why>)`) into the briefing as-is. If a watermark row has
  `remaining` > 0, say how many messages are still waiting for the next run.

## /gm

Good Morning — daily wake-up briefing.

0. Run the Preflight above.
1. `mempalace_status` — wake up
2. `mempalace_diary_read("iga", last_n=3)` — load recent context
   - Then catch up on what was said after the newest diary entry: `python3 skills/session-continuity/engine/sessions.py --list --since <that entry's time> --exclude-current` (if the entry carries only a date, use the start of the next day). A session listed there was never swept, because a day ended without `/eod` or the talk continued after it. Read those sessions and persist what is missing before briefing (`skills/session-continuity/SKILL.md`). Carry any `⚠️` line it prints into the briefing.
3. `mempalace_search` for user identity
4. Check calendar for today's events, and run the Time-critical alerts deviation check above (its lines go first in the briefing)
5. Run Important mail above, then check tasks for today: open `important` tasks first, highlight overdue
6. Search MemPalace for active project flags
7. Start the response with "📅 [Day], [Month] [Date] — Good Morning"

## /back

Welcome Back — mid-day re-entry briefing.

0. Run the Preflight above.
1. `mempalace_status` — wake up
2. `mempalace_diary_read("iga", last_n=1)` — load most recent session
   - Then list today's other sessions (`python3 skills/session-continuity/engine/sessions.py --list --day <today> --exclude-current`) and search MemPalace for what they settled, so the briefing reflects the whole day and not only this conversation.
3. Check calendar for remaining events today, and run the Time-critical alerts deviation check above (its lines go first in the briefing)
4. Run Important mail above, then check tasks for remaining work today, open `important` tasks first
5. Start the response with "🔄 [Day], [Month] [Date] — Welcome Back"

## /eod

End of Day: wrap-up of the whole day and diary write.

0. Run the Preflight above.
1. Review every session of the day, not only this one, for facts not yet persisted to MemPalace, and store them now. The user talks to one Iga across sessions and harnesses, so a fact said in another session today is Iga's to keep. Follow "The end-of-day sweep" in `skills/session-continuity/SKILL.md`; review this conversation from context. If the skill is missing or prints a `⚠️` line, carry it into the briefing (`⚠️ other sessions unavailable (<why>)`) and review what is reachable.
2. Update tasks — mark completed, review remaining
3. `mempalace_diary_write`: write the day's summary (all sessions) in AAAK format
4. Flag anything important for tomorrow's `/iga gm`; any `important` task still open stays at the top of it

## /hi

Context-aware single entry point (aliases: `/hi!`, and a bare
"hi"/"hi <assistant-name>" greeting with no other task). It does NOT add
behavior — it INFERS which existing ritual to run (`/gm`, `/back`, or
offer `/eod`) from live context and then runs that ritual's steps
verbatim. Explicit `/gm` `/back` `/eod` still work and win if typed.

1. Get the LIVE local time — run `date "+%Y-%m-%d %H:%M %A %Z"`. NEVER
   infer time-of-day from any statically injected date (that's date-only,
   no clock).
2. `mempalace_status` + `mempalace_diary_read("iga", last_n=3)` — find
   the most recent diary entry's date and kind (morning vs eod vs weekly).
3. Dispatch:
   - No diary entry dated today (last entry is a prior day, typically an
     `/eod`) → first contact today → run `/gm`.
   - Today already has a `/gm`/morning entry and the gap since the last
     interaction is > ~2 h → run `/back`.
   - Local time ≥ 20:00, a `/gm` ran today, no `/eod` yet, user not
     mid-task → one `AskUserQuestion`: wrap the day (`/eod`) or quick
     check-in (`/back`); run the pick.
   - Ambiguous → `AskUserQuestion` with "Morning kickoff (/gm)", "Back
     from a break (/back)", "Wrap up (/eod)"; run the choice.
4. Prefix the ritual output with ONE line naming the inference, e.g.
   _"(09:12, first contact today → morning kickoff)"_, so it is
   transparent and correctable. If the guess is wrong the user says so
   and you switch rituals.

Override surface: per-user threshold tweaks or extra signals go in
`rules/commands.local.md` under a `## /hi` section, which extends and
takes precedence over this baseline for the `/hi` command (the standard
three-layer loading order — generic baseline first, `.local` wins).

## /focus

Focus on a project — load context from MemPalace and connected tools.
Usage: `/iga focus <project-name>`

1. `mempalace_search` in `projects/<project-name>` for project context
2. Search MemPalace for recent decisions related to this project
3. Check connected project management tools for open issues/tasks
4. Read `rules/<project-name>.md` if it exists for project-specific preferences

## /plan

Plan — propose prioritized time blocks for the day.

1. Check calendar for today's fixed events (meetings, appointments)
2. Check tasks for today's priorities
3. Search MemPalace for user schedule preferences and habits
4. Propose time blocks around fixed events, prioritizing by urgency

## /brief

Brief — structured sync across all domains.

1. Check calendar — recent and upcoming events
2. Check tasks — status across all projects
3. Search MemPalace for active project flags and pending decisions
4. Present a structured sync report
5. After briefing: update MemPalace with any new context surfaced
