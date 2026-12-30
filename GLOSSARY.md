# Auto Compact for Claude

This plugin schedules compaction for idle Claude conversations in Paseo and tracks the outcomes of automatic and manual requests.

## Language

### Conversations and activity

**Conversation** — The continuing exchange a user opens in Paseo. A conversation can span several Claude sessions.
_Avoid_: Session when referring to the whole conversation

**Claude session** — The Claude Code session associated with a conversation. Its identity can survive a restart.
_Avoid_: Launch

**Launch** — One running instance of Claude Code for a conversation.
_Avoid_: Conversation, session

**Observer** — The Claude Mod that records activity and checks compaction requests inside a launch.
_Avoid_: Scheduler

**Ordinary reply** — A completed Claude response to ordinary input, including a background notification. A compaction result is a separate kind of activity.
_Avoid_: Turn end when referring to a completed reply

### Scheduling

**Idle delay** — The configured wait after an ordinary reply before automatic compaction is due.
_Avoid_: Cache lifetime

**Cache window** — The period during which an automatic request is expected to benefit from the prompt cache.
_Avoid_: Idle delay

**Reservation** — A schedule for automatic compaction tied to a particular completed activity.
_Avoid_: Operation, pending command

**Skip** — A decision to pass over one reservation while leaving automation enabled.
_Avoid_: Disable

### Compaction

**Operation** — One accepted automatic or manual compaction request, from acceptance through its final outcome.
_Avoid_: Reservation

**Preparation** — The observer’s record of a particular command attempt awaiting a matching command.
_Avoid_: Receipt

**Dispatch** — The handoff of a compaction command to Paseo for delivery to Claude.
_Avoid_: Completion

**Receipt** — Evidence recorded by the observer for a particular compaction attempt.
_Avoid_: Confirmation of success

**Compaction boundary** — The point in a conversation’s history where compaction separates earlier context from the context that follows.
_Avoid_: Turn end
