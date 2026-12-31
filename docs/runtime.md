# Runtime contract

A **reservation** schedules automatic compaction for one completed Claude activity. An **operation** tracks one automatic or manual request through its final outcome. Cancelling a countdown affects a reservation. Once dispatch begins, the plugin must account for a command that may already have reached Claude.

## Compatibility

Paseo 0.16.2 or later is required on the daemon and client. This minimum protects steered messages during [input overlap](#input-overlap). A Claude provider or profile must use a native Claude Code executable that supports [Mods](https://code.claude.com/docs/en/plugins/mods/overview). The bundled executable may lack that capability. Hooks and managed policy must allow the plugin’s observer to load.

Only available, unarchived Claude conversations belonging to the user qualify. Internal agents, background agents and child agents are excluded.

Only open conversations qualify for scheduling, changes and compaction. A closed conversation can still show the last retained terminal outcome for that conversation. It has no live status row or Settings entry. Viewing the result cannot reopen a session or start an observer. An empty history means no result is retained. A refusal or an older server without history support must not be presented as empty history.

### Access

Every plugin request and subscription requires permission to manage the host (`daemon.manage`). From Paseo 0.23, an account with that permission can still be limited to certain conversations or to reading them. The plugin applies those limits to each conversation. Settings also reads the provider list, which requires `daemon.read`. Without it, the app can identify the built-in Claude provider but cannot verify custom profiles. Earlier hosts give the plugin no account information to apply.

- **Reach.** Confirm the exact conversation with the account’s own access before returning or changing saved state. Report a conversation out of reach the same way as one that does not exist.
- **Changes.** Also require `workspace.write`. Confirm again after waiting for saved state. Both the conversation and write permission must have been confirmed within the last second when the saved state is ready. Otherwise check again before changing it.
- **Conversation events.** Confirm access before each event. A refusal ends the subscription.
- **Conversation switch.** Changing the switch and reading its status back share 25 seconds. A saved change succeeds even when the status could not be read back in time. The next status read shows it.
- **Whose access applies.** Check and send **Compact now** with the requesting account’s access. Automatic compaction, observation and recovery use the plugin’s own.

A manager who can edit defaults but cannot list providers can still change automation, the threshold and the idle delay. A refused listing shows no provider names or counts.

## Session setup

An interactive open adds the observer for that session, preserving the configured command, environment and other plugins. History-only access changes nothing.

Only the newest successful eligible open in this plugin instance authorizes sending. An interactive open revokes the previous authorization immediately. A failed or ineligible open cannot leave an old session authorized. Neither manual nor automatic compaction may run against a session awaiting reopen.

| Event | Effect |
| --- | --- |
| Reopen with an intact, compatible observer | Reuse it. A late completion of an older open cannot replace the newer session. |
| Observer changes or cannot be safely reused | Use a fresh observer on the next launch. Until then, the old session can still report activity but cannot receive a plugin command. |
| Plugin restart or update | A previous countdown cannot trigger a send. Paseo opens the session on the next message at the latest, subject to deferred reopening. A new reply can earn a fresh reservation. |
| Paseo idle cleanup | Closing the runtime invalidates the reservation. An ordinary message resumes the saved conversation. |

Paseo 0.16.2 reopens the session on resume. From 0.17, an unchanged observer alone does not force a reopen. From 0.20, Paseo can defer a required reopen until background tasks and subagents finish.

## Scheduling and recovery

### Automatic compaction

Only a newly observed ordinary Claude reply can create a reservation. This includes a reply to a background notification. Installation, historical messages, compact commands and duplicate completion events cannot schedule the same activity again.

The plugin checks the current session, activity, provider, settings, context size, cache window and idle state again before dispatch. All automation switches must allow the conversation. Context usage must be known and at least the configured threshold. Both Paseo and Claude must be idle, with no [waiting input](#input-overlap), permission request or competing work.

| Change before dispatch | Reservation |
| --- | --- |
| New activity, changed session or model, or lost eligibility | Invalidate the old schedule. |
| Global, provider or conversation switch turned off | Hold the reservation. Re-enabling all applicable switches within the delivery window allows it to run. |
| Threshold or delay changed | Reevaluate against the current policy. A change can block dispatch. |
| Settings, activity or Paseo’s message queue temporarily unreadable | Preserve the reservation for rechecking. Missing information cannot establish a change or authorize a send. |
| Delivery window missed, including during sleep | Expire without replay. |

Once sending starts, disabling automation may be too late. Even if the switch stops that attempt, automation never repeats the activity.

A conversation can be observed without its view being open. Check the affected conversation at turn end, revisit outstanding work every ten seconds and scan for missed activity every minute. A slow or failed read must not lose other conversations’ replies. Concurrent refresh requests share a follow-up pass. A stalled pass stops blocking the next pass after one elapsed minute. Each conversation read gets up to five seconds.

### Cache evidence

The idle delay and the cache lifetime start at different times.

- **Due time** = reply end + configured idle delay.
- **Cache cutoff** = cache start + cache lifetime − 30 seconds.

Use the model request start for the cache clock. Without a request record, use the ordinary reply end if available. A missing or future start gives no usable cache window.

The due time and the time of each automatic cache check must fall strictly before the cutoff. Claude checks again before summarizing. The 30-second margin leaves time for the request to reach the model.

```text
Request starts                                       Cache expires
|<--------------------- cache lifetime ------------------------->|
|       Reply ends                  Due time          Cutoff     |
|       |<------ idle delay ------->|                 |<- 30 s ->|
+-------+---------------------------+-----------------+----------+--> time
                                    |<-- usable time->|
                                    |<---- 5 min grace ------------->|
```

The scheduler allows up to five minutes after the due time for delivery. In the example, the cache cutoff closes the window first. If the reply itself takes long enough, even a delay shorter than the cache lifetime can miss the cutoff. Neither limit shortens [observation of a dispatched operation](#dispatch-and-deadlines).

Use cache writes from the current session, model and context since the last compaction. A current write takes precedence over explicit cache policy, which takes precedence over an older write. Mixed durations use the shortest write. If neither usable writes nor policy establish a lifetime, assume one hour.

The plugin never shortens the selected delay or changes Claude’s cache policy. Actual retention may differ from the assumption, so a cache hit is not guaranteed.

### Conversation controls

| Action | Contract |
| --- | --- |
| Conversation switch | Save the choice even if the following status read fails. |
| Skip this time | Cancel only the matching pending reservation. If eligibility or settings cannot be verified, allow cancellation without undo. |
| Undo skip | Restore the original deadline only for a matching user skip. New activity, a session or delay change, expiry or an attempted operation prevents restoration. |
| Compact now | Require confirmation and an eligible, authorized, idle session. Ignore automation switches, token threshold and cache window. Context usage may be unknown. |

Skip and undo both return `reservation_changed` for a stale revision. **Undo skip** returns `reservation_changed` for a mismatched skip ID and `undo_expired` for a matching skip that can no longer be reversed. The controls use the returned state, including the cause of a skip, and never assume a requested change succeeded.

### Input overlap

On daemons with the queue interface (Paseo 0.19.0 and later), an individual conversation check treats any unheld queued message as waiting input, including one being handed over, regardless of sender. A held message, for example after Stop, does not count. If a required queue read fails, that check cannot authorize a send. Older daemons expose no queue to the plugin.

The idle check and send are not atomic. A message sent directly to an idle conversation can bypass the queue, and input arriving after the check can still be interrupted. Claude checks the request again before summarizing.

A main turn consumes input submitted before it starts. Notifications delivered into an active turn do not count as queued input. Prompts waiting for a later turn remain pending. Child turns and compact commands cannot consume them. An early Paseo completion event cannot override Claude’s activity.

During compaction, Paseo delivers steered messages and messages from other agents afterward. An explicit interrupt stops compaction. Later input alone proves neither success nor failure.

## Operation storage and recovery

### Acceptance and identity

Persist an operation before acknowledging it. Each conversation permits one pending operation across both modes. A concurrent request returns the existing operation. Different conversations can proceed independently without a global concurrency limit.

Resolve retained IDs and previous attempts before checking current eligibility. Within one state store, identical input under the same ID returns the existing operation. Conflicting reuse returns `idempotency_conflict`. A new ID for activity already attempted returns the prior outcome unless a manual retry is safe under [Outcomes](#outcomes).

A lost acknowledgement leaves submission unconfirmed. Within the same app process, the controls reuse the ID for unchanged input, even after closing and reopening. Changed input requires a new ID. A refusal for lack of access can also arrive after sending, so keep observing the operation. Older clients without an ID cannot recover by ID. Restarting the app loses unconfirmed local input, but accepted operations remain discoverable. Closing the controls or continuing the conversation does not erase the result.

### Dispatch and deadlines

Before sending, durably mark the operation as possibly sent. Admit that marker only once, while the attempt is active and before its deadline. A marker that persists after a timeout still prohibits resending.

| Phase | Limit |
| --- | --- |
| Manual dispatch admission | 10 seconds from acceptance |
| Automatic dispatch admission | 3 minutes from acceptance, capped by the [delivery grace period](#cache-evidence) |
| A **Compact now** request, answered once its command is sent | 25 seconds |
| Each pre-dispatch read | 5 seconds |
| Saving the dispatch marker and calling Paseo | 30 seconds each |
| Live observation | 2 minutes from send |
| Cleanup | 1 additional second |
| Completion evidence | 3 minutes from the dispatch marker |

Each request keeps its original deadline through queueing, reads and submission. At that deadline, start no further work for the request and discard late answers. A timeout bounds waiting. It cannot cancel work already issued or establish non-delivery.

- **Before the marker**, retry transient failures with bounded backoff until the dispatch deadline. Unsent automatic work can resume after restart. An unsent manual request expires once the client’s request ends, including on restart. A definitive refusal, busy or changed session, missing observer or required reopen ends the attempt.
- **After admission**, a late save may still permit sending if the wait remains active, the observation window is open and the authorized launch still matches. An abandoned save cannot initiate a send.
- **With a stored marker**, recovery can only observe the outcome. Discard any earlier retry schedule. If the marker’s persistence is uncertain, establish durable state before deciding what to do.

### Completion evidence

Success requires all three conditions for the same request.

1. Paseo reports a new compaction boundary on the command’s own completed turn.
2. Claude confirms compaction for the matching attempt.
3. The Claude session still matches.

A successful send call, unrelated turn or missing history cannot establish success. A failed command turn, confirmed session mismatch or matching Claude failure establishes failure even when another source is unavailable.

**Claude confirmation.** When policy suppresses compaction hooks, a reset of live context usage can confirm completion. With a valid baseline, check at command return and every half second for up to ten seconds. Persistently unchanged usage at the deadline means failure. Missing readings or another main model request before a reset leave the outcome uncertain. Without a baseline, only the completion hook can confirm success.

**Query restart.** A matching refusal from a restarted Claude query in the same launch and session establishes failure. A generation change alone, generic cancellation or unrelated receipt cannot settle the operation.

**Lost timeline.** Reconnecting, replacing or rewinding the timeline, or losing its subscription invalidates prior live boundary evidence, even if saving that revocation fails. Preserve established failures. Recheck the latest 200 entries by request ID at most once per second, across as many pages as the host needs. Pages count only as one unchanged history of one Claude session. A further loss during a read invalidates its boundary and session snapshot. A read that cannot be completed proves nothing.

**Recovery.** Wait for host attachment. Check Claude and timeline evidence independently. After confirming Claude’s completion, fetch history again within the same inspection window. Hosts that support rewind must still show the command and boundary. Older hosts that lose IDs on restart may use a stored boundary. If history omits the session, check the current session. An absent session leaves success unconfirmed.

Continue checking unresolved operations after live observation ends, including across restart. Make one final check after the evidence deadline. A native record dated by the deadline counts even if read later. Undated records use the observation time.

### Outcomes

| Result | Meaning |
| --- | --- |
| `completed` | All completion evidence matches. |
| `failed_before_dispatch` | The attempt stopped without sending. |
| `expired_before_dispatch` | The dispatch deadline passed without sending. |
| `failed_after_dispatch` | Failure is established, but the command may have been sent. |
| `unknown` | Delivery or completion cannot be established. |
| `legacy_outcome` | Older history lacks reliable dispatch information. |

Only the two before-dispatch outcomes permit a fresh manual attempt for the same activity under a new ID. A blocked submission reports the reason without accepting new work. For potentially sent commands, the controls direct the user to check the conversation first.

### Request isolation

Each preparation of a command has its own identity. Late evidence or cleanup cannot affect a newer preparation, even for the same operation. Older records without that identity match by operation ID. Writes for the same conversation must preserve order even after a wait expires.

The observer checks at most one manual `/compact` against each preparation. A leftover preparation can therefore capture or refuse the next manual command. If request validity or prior consumption cannot be established, refuse the ambiguous command and require a reopen. Claude’s own automatic compaction remains unaffected. A second compaction admitted during another leaves the earlier outcome unknown.

Retire preparations after completion and recover leftovers on startup across both the current and preceding active launch. Keep preparations for potentially sent operations still under observation. Retire finished operations according to their dispatch markers. Retire unmarked pending or missing operations as unsent. For sent operations, either matching activity or a receipt can establish consumption. If neither does and a source is unreadable, leave the preparation intact. Retirement never sends a command. A failed retirement cannot change the operation result or block other conversations.

### Persistence and shutdown

One plugin instance under one Paseo daemon owns the state. Concurrent writers, abrupt daemon crashes and power loss have no durability guarantee.

- Serialize changes and recheck current state before committing. Reject updates from superseded workers. Slow host calls and observation must not block unrelated state changes.
- Confirm a save only when the intended state is known to be on disk. A reported write error can still leave a confirmed save. Cleanup failures do not undo it. If the outcome is uncertain, discard cached state and reread before proceeding.
- Retry failed outcome saves locally. Unreadable state blocks dependent decisions. A pending operation continues to prevent another dispatch for that conversation.
- On shutdown or failed startup, stop admitting writes and new work, end waits and release resources independently. In either case, work in flight can finish. A write can publish new state only if the final file replacement was already requested when teardown began. Normal shutdown waits for durable writes to settle before handoff. Failed startup returns the original error without waiting for outstanding writes to finish.

## Conversation status

The pill reflects current state even below the threshold. An active compaction takes precedence over changed switches. Brief refreshes hide stale countdowns without introducing a new label.

| Label | Condition |
| --- | --- |
| **Compact off** | A global, provider or conversation switch disables automation. |
| **Compact on** | Automation is enabled without a usable future countdown. Skipping, expiry and completion leave automation enabled. |
| **Compact 55m** | A valid future reservation meets the threshold. Show remaining minutes, seconds in the final minute or whole hours beyond an hour. |
| **Compacting…** | An operation is running. |
| **Needs check** | The controls explain the problem and next action under **Check compact**. |
| **No access** | Paseo refuses this account the status. Hide earlier results until a read succeeds. |

An account with read-only [access](#access) sees status and results without the actions.

Actionable problems include failed or uncertain outcomes, unreadable settings, persistent refresh failures, an incompatible delay and observer faults. Pending input a minute after a reply while otherwise idle warrants checking the conversation. It does not prove lost input.

An observer with no activity is starting until a turn begun after opening finishes. If it still has no activity, report that it failed to load. A partial write warrants waiting. Setup failure or unreadable activity warrants reopening. Report setup failure ahead of an old reservation or missing usage, but preserve active work, failed or uncertain outcomes, settings errors, disabled automation and busy status.

Controls use structured state and reason codes. Unknown codes fall back to generic text. Diagnostic messages never determine available actions or appear as status text.

### Refresh and reconnect

- Discover eligible conversations while Paseo is visible. Only a complete listing or explicit change can remove a missing conversation’s pill. Older pages cannot override newer changes. Refresh on return to visibility and every five minutes while visible.
- When Paseo refuses this account the listing, remove the pills and ask again at the next refresh.
- Refresh affected views after confirmed changes and on subscription or reconnection. Global changes refresh all views. Failed saves publish nothing. Discard stale reads after commands. Changes arriving during a read require a follow-up read without delaying unrelated views.
- Poll only while the view is active. Check conversation status every ten seconds even with a live subscription. Back off after repeated failures and reset the backoff across conversations on recovery. Poll Settings counts only when updates are unavailable or a read failed.
- Follow a pending manual operation until it finishes. If the record is missing 30 seconds after tracking begins, stop polling for it. An active operation in the conversation status still counts as in progress.
- A failed Settings listing offers retry rather than partial counts. The provider choices and conversation counts share five seconds. Leave out conversations no longer in [reach](#access). If access cannot be confirmed in time, fail the whole listing. Closing a conversation subscription or stopping the plugin ends even a pending subscription opening quietly. A stopped installation or obsolete subscription cannot change visible state.

## Diagnostics

Report failures with their subject, stack and causes in the host plugin log. Preserve independent failures, including late failures and cleanup errors. Shared failures count once. Suppress repeated causes for the same subject for one elapsed hour. During shutdown only duplicate reports of the same failure are suppressed.

| Condition | Reporting |
| --- | --- |
| Host does not answer | Report after 30 uninterrupted seconds without a response. |
| Local timeout or failed claim | Report immediately. Attribute a timeout to an operation only when its own limit is reached. The directory listing has five seconds from request arrival. A shorter shared deadline can end a dependent read without indicating a host fault. |
| Retriable pre-dispatch fault | Carry the latest cause until expiry or stop. Report a failed retry save and its associated fault immediately. |
| Post-dispatch observation fault | Preserve the failure for diagnosis and continue checking independent evidence. |
| Expected refusal, refusal for lack of access, plugin stop or host shutdown | Do not report as a defect. |

Observer faults stay out of the transcript and do not invalidate unrelated evidence. Report each recorded fault once per launch per plugin instance, increases in dropped faults and invalid fault records. Screen requests expose fixed error text while the log retains diagnostic detail.

Client defects use bounded reports including up to five causes. Do not retry failed reports. Drop them when the host does not answer and surface other reporting failures to the app. Failed settings saves remain visible to the user.

## Upgrade and rollback

State from earlier versions needs no conversion.

An operation’s own ID identifies its message, receipt and recovery evidence. A manual operation may also store the ID its client requested. Controls and lookups then use the requested ID, unique within its conversation. This version gives new manual operations a single ID for both purposes. It preserves requested IDs already in state through every save, restart and retry.

Roll back only to a version that preserves requested IDs once state contains any. v1.3.2 and earlier discard them on save, so lookup by those IDs stops working permanently. These versions can also send an accepted but unsent manual request after restart. An operation already marked as possibly sent is still not sent again by v1.3.2.

## Upgrading from the previous execution path

Older installations that replaced the Claude command must restore it using the previous version or its saved command receipt before removing referenced files. This plugin does not own or restore that command. Migration expires old reservations and preserves settings, conversation choices, completed history and explicit skips.

v1.0.2 can still read the state, with less protection than [rollback](#upgrade-and-rollback) to a supported version. Detailed operation history is lost, finished activities cannot run again and pending attempts become uncertain. Upgrading again treats prior attempts as legacy history. Unknown state versions and invalid state block execution.

Older running observers may support live execution without durable completion or restart evidence. Reopen sessions to load the updated observer.

## History retention

Operation history and receipts become eligible for deletion seven days after the later of creation and final update. Reads and duplicate requests do not extend retention. Pending or younger records cannot be evicted to meet a size limit.

Cleanup runs at startup and hourly, even offline or with automation disabled. Each pass handles up to 100 expired operations and 100 orphan receipts. Delete receipts before removing their operations. A failed deletion keeps the operation queryable. Sweep orphans only after confirmed changes, protecting all retained operations. Failures and backlog can extend retention.

After deletion, lookup returns `null` and ID deduplication ends. A missing record cannot prove non-delivery. Use a fresh ID for new intent. The latest activity guard, status, conversation choices and skip policy survive removal of detailed history.

## Data

Settings, reservations and observer data share `PASEO_HOME`, defaulting to `~/.paseo` when unset or empty. The observer records the transcript path supplied by Claude. The plugin server reads a bounded portion of the transcript for usage metadata. The plugin stores identifiers, timing, request policy, transcript path, derived cache information and outcomes without copying prompts, replies or credentials. It does not read provider authentication or other plugins’ runtime registries. Claude continues sending content to its configured provider.

Prune earlier observer launches independently at startup and hourly when closed or inactive for a day. Use file age if activity is unreadable. Preserve the newest launch, its predecessor until the new launch runs, and any launch being opened. Leave conversations with unreadable launch information intact. A failed removal must not block other conversations.
