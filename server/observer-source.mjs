// Runs inside Claude's Mod sandbox. No stdio interception, sockets or model calls.
// Only identifiers, activity and reported usage are persisted, never message text.
import {
  CACHE_DEADLINE_MARGIN_MS, CLOCK_STEP_TOLERANCE_MS, MOD_FAULT_LIMIT, MOD_FAULT_MESSAGE_MAX,
  OBSERVER_FILE_MAX_BYTES, QUERY_RESTARTED_REFUSAL,
  parseCheckedState, parseModFaults, parseObserverRequest,
} from '../shared/observer.ts';
import { createQueue } from '../shared/queue.ts';

// The fixed texts the observer answers with (design record §2.3 Terms).
const VERIFY = 'Auto Compact could not verify the reservation';
const REOPEN = 'Auto Compact could not read its reservation. Reopen this conversation, then run /compact again.';
const CANCELLED = 'Auto Compact cancelled its pending /compact. Run /compact again to compact manually.';
const NOT_OBSERVED = 'Compaction completion could not be observed';
const NOT_COMPLETED = 'Claude returned without completing compaction';
const SUPERSEDED = 'Another /compact started before this one was observed';
const QUERY_RESTARTED_REASON = 'Claude query restarted before compaction ran';
const RESERVATION_CANCELLED = 'Reservation cancelled';

// The /compact whose context reset is being read after the command returned.
// Time after /compact returns to wait for the live window to report the reset.
const CONFIRMATION_WINDOW_MS = 10_000;
// How often to read the live window during that time.
const CONFIRMATION_READ_INTERVAL_MS = 500;
// A running observer rewrites its ledger this often, so the server can tell a
// live launch from an ended one: it ignores a ledger a minute old.
const HEARTBEAT_MS = 5_000;

// An unreadable request, as the admission decision sees it.
const UNREADABLE = { kind: 'unreadable' };

// The one terminal outcome of a write: the ledger or the clock could not be
// written. Every failure a save records is carried by a later save; a failed
// save never requests another.
class SaveFailed extends Error {
  constructor(reason) {
    super(`Claude observer save failed (${reason})`);
    this.name = 'SaveFailed';
    this.reason = reason;
  }
}

let state;
let configuration;
// One serial queue of saves per generation (shared/queue.ts).
let writes;
// One restore per generation, awaited by the writer and by admission.
let restored;
// Records settled and not yet carried by a written receipt, keyed by operation ID.
const pendingReceipts = new Map();
// The last receipt value written for an operation, so a heartbeat or a later
// activity never recreates one retention removed.
const lastReceiptValue = new Map();
// The confirmation window of the record at C5, or null.
let confirming = null;
let heartbeat;
// The active command (Terms, B4), or null.
let command = null;
// Each guarded call's invocation, by the `next` its handler and catch share.
const invocations = new WeakMap();
// The `next` of a PreCompact that ran while a command was active (N1), with
// the record that command owned then (null for none).
const nestedCalls = new WeakMap();
// Records whose downstream has run (Terms: `downstreamRan`); never persisted.
const downstreamRan = new WeakSet();
// Loop state of the hooks other than the guarded ones.
let requestStartedAt = null;
let ordinaryTurnId = null;
// A later main step proves that an SDK follow-up was folded into this turn.
// Keep that evidence ephemeral until a successful completion commits it.
let pendingCurrentTurnInputs = 0;
let absorbedCurrentTurnInputs = 0;

const messageOf = error => error instanceof Error ? error.message : String(error);
const isPlainRecord = value => typeof value === 'object' && value !== null && !Array.isArray(value);
// A fault's message is one line of at most MOD_FAULT_MESSAGE_MAX characters.
const oneLine = message => String(message).replace(/[\r\n]+/g, ' ').slice(0, MOD_FAULT_MESSAGE_MAX);
const utf8Length = text => new TextEncoder().encode(text).length;
const receiptPathFor = id => configuration.receipts
  ? configuration.receipts + '/' + encodeURIComponent(id) + '.json' : null;
// A request's preparation key: its preparation, or its ID for a request an
// earlier server prepared without one.
const preparationKey = request => typeof request?.preparation === 'string' ? request.preparation : request.id;

// A fault as the ledger keeps it (Terms "Fault"): stamped (`at`) by the save
// that writes it, capped at MOD_FAULT_LIMIT with the overflow counted.
function addFault(fault) {
  state.faults.push(fault);
  while (state.faults.length > MOD_FAULT_LIMIT) {
    state.faults.shift();
    state.faultsDropped++;
    if (state.faultsDroppedSince === null) state.faultsDroppedSince = state.generation;
  }
}

// `operation` is the record or request identity a fault concerns, of which
// only its operation ID and preparation are copied; `called` is a hook catch's
// `next.called` (Terms "Fault").
function recordFault(stage, kind, message, { operation, called } = {}) {
  const fault = { id: crypto.randomUUID(), generation: state.generation, at: null, stage, kind,
    message: oneLine(message) };
  if (typeof operation?.id === 'string') fault.operationId = operation.id;
  if (typeof operation?.preparation === 'string') fault.preparation = operation.preparation;
  if (typeof called === 'boolean') fault.called = called;
  addFault(fault);
}

// The operation a read request names, in any state that names one.
const requestIdentity = seam => seam.kind === 'prepared' ? seam.request : seam;

// One settlement for every record (M3): only a current, running record leaves
// `running`, and an attributed one enters the pending receipts (M4).
function settle(record, status, reason) {
  if (!record || state.compact !== record || record.status !== 'running') return false;
  record.status = status;
  record.reason = reason;
  if (typeof record.id === 'string' && record.id) pendingReceipts.set(record.id, record);
  return true;
}

// Settles the current record if it is still running.
function settleCurrent(status, reason) {
  if (state.compact) settle(state.compact, status, reason);
}

// Restore across generations (table R). One promise per generation, awaited by
// the writer and by admission; it records its own faults and never rejects for
// a file the observer could not read.
function restore($) {
  restored ??= (async () => {
    // R1, R2, R4 and R6: nothing says what this launch checked. This
    // generation's own diagnostics stay as they are (R1, R2, R4, R8).
    const unknown = (stage, kind, message) => {
      recordFault(stage, kind, message);
      state.checkedUnknown = true;
      state.checkedPreparation = null;
    };
    let text;
    try {
      text = await $.fs.read(configuration.ledger);
    } catch (error) {
      unknown('restore.read', 'rejected', messageOf(error));
      return;
    }
    let ledger;
    try {
      ledger = JSON.parse(text);
    } catch (error) {
      // JSON.parse of a string fails only with a SyntaxError; anything else is
      // not this file's content.
      if (!(error instanceof SyntaxError)) throw error;
      unknown('restore.parse', 'unreadable', 'not valid JSON');
      return;
    }
    if (!isPlainRecord(ledger)) {
      unknown('restore.validate', 'unreadable', 'invalid ledger');
      return;
    }
    // The placeholder of a first start restores nothing (R3).
    if (Object.keys(ledger).length === 0) return;
    // Another launch's ledger, or one whose launch cannot be read, says nothing
    // about what this launch checked (R4).
    if (ledger.launchId !== state.launchId) {
      unknown('restore.validate', 'unreadable', 'invalid launchId');
      return;
    }
    // Diagnostics and the checked state restore independently (R5–R8).
    const diagnostics = parseModFaults(ledger);
    if (diagnostics.kind === 'valid') {
      // R7: the inherited faults go ahead of this generation's, and the counts
      // add up, so a drop either generation counted stays counted.
      const current = state.faults;
      state.faults = [];
      state.faultsDropped += diagnostics.faultsDropped;
      state.faultsDroppedSince = diagnostics.faultsDroppedSince ?? state.faultsDroppedSince;
      for (const fault of [...diagnostics.faults, ...current]) addFault(fault);
    } else {
      recordFault('restore.faults', 'invalid_faults', `invalid ${diagnostics.field}`);
    }
    const checked = parseCheckedState(ledger);
    if (checked.kind === 'valid') {
      state.checkedPreparation = checked.checkedPreparation;
      state.checkedUnknown = checked.checkedUnknown;
    } else {
      unknown('restore.validate', 'unreadable', `invalid ${checked.field}`);
    }
  })();
  return restored;
}

// The receipt's value for a finalized record. It is encoded from the same
// record object the ledger snapshot carries (M4).
function receiptValue(record) {
  return JSON.stringify({
    id: record.id, launchId: state.launchId, generation: state.generation,
    sessionId: state.sessionId, revision: record.revision, status: record.status,
    reason: record.reason ?? null, observedAt: record.observedAt,
    ...(record.refusal ? { refusal: record.refusal } : {}),
    ...(typeof record.preparation === 'string' ? { preparation: record.preparation } : {}),
    ...(record.prepared ? { prepared: record.prepared } : {}),
  });
}

// The ledger as written, with the faults and counts current at this moment.
const ledgerText = core => JSON.stringify({ ...core, faults: state.faults,
  faultsDropped: state.faultsDropped, faultsDroppedSince: state.faultsDroppedSince });

// One save, as the queue's entry (design record §2.3 Writer steps 1–8).
function save($) {
  return writes.run(async () => {
    await restore($);
    let now;
    try {
      now = await $.clock.now();
    } catch (error) {
      // D2: nothing is written by this save.
      recordFault('save.clock', 'rejected', messageOf(error));
      throw new SaveFailed('clock');
    }
    // A save is the observer's clock: a step back clears the cache evidence.
    if (state.updatedAt && now < state.updatedAt - CLOCK_STEP_TOLERANCE_MS) {
      state.cacheRequest = null;
      state.ordinaryEndedAt = null;
      state.clockEpoch++;
    }
    state.updatedAt = now;
    // Finalize, snapshot and batch synchronously, before any write (M4).
    for (const record of pendingReceipts.values())
      if (typeof record.id === 'string') record.observedAt ??= now;
    if (state.compact?.id && state.compact.status !== 'running') state.compact.observedAt ??= now;
    // A whole copy: a hook that changes the state while a receipt is written,
    // such as a turn that starts, belongs to the next save, not to this one.
    const core = JSON.parse(JSON.stringify(state));
    const batch = [...pendingReceipts].map(([id, record]) => ({ id, record, path: receiptPathFor(id),
      value: receiptValue(record) }));
    // A receipt survives later activity and retention. A failed write stays
    // pending; the entry itself does not reject (D11).
    for (const receipt of batch) {
      if (!receipt.path || lastReceiptValue.get(receipt.id) === receipt.value) continue;
      try {
        await $.fs.write(receipt.path, receipt.value);
        lastReceiptValue.set(receipt.id, receipt.value);
        if (pendingReceipts.get(receipt.id) === receipt.record) pendingReceipts.delete(receipt.id);
      } catch (error) {
        recordFault('save.receipt', 'rejected', messageOf(error), { operation: receipt.record });
      }
    }
    for (const fault of state.faults) if (fault.at === null) fault.at = now;
    let text = ledgerText(core);
    // D17: drop the oldest fault to make room, but keep the size report itself:
    // it is the diagnostic that explains a stale ledger, so it survives until a
    // save fits and writes it.
    while (utf8Length(text) > OBSERVER_FILE_MAX_BYTES) {
      const oldest = state.faults.findIndex(fault => fault.stage !== 'ledger.size');
      if (oldest === -1) break;
      state.faults.splice(oldest, 1);
      state.faultsDropped++;
      if (state.faultsDroppedSince === null) state.faultsDroppedSince = state.generation;
      text = ledgerText(core);
    }
    if (utf8Length(text) > OBSERVER_FILE_MAX_BYTES) {
      if (!state.faults.some(fault => fault.stage === 'ledger.size'))
        recordFault('ledger.size', 'too_large', `over ${OBSERVER_FILE_MAX_BYTES} bytes`);
      throw new SaveFailed('ledger');
    }
    try {
      await $.fs.write(configuration.ledger, text);
    } catch (error) {
      recordFault('save.ledger', 'rejected', messageOf(error));
      throw new SaveFailed('ledger');
    }
  });
}

// `persist` awaits the save and never rejects (D16); the save path records the
// faults it owns.
function persist($) {
  return save($).catch(error => {
    if (error instanceof SaveFailed) return;
    recordFault('save.defect', 'defect', messageOf(error));
  });
}

// Starts a save without waiting for it (M10): a held write must not hold the
// answer or the next hook step.
function startPersist($) {
  persist($);
}

// A usage reading's meaning: a reset (no fill), a fill, or a shape the runtime
// does not promise. A resolved value of an unexpected shape is a failure of
// that read (D6, D7).
function usageOutcome(value) {
  if (!isPlainRecord(value) || !isPlainRecord(value.context))
    return { kind: 'invalid', message: 'unexpected session.usage value' };
  return value.context.tokens === undefined ? { kind: 'reset' } : { kind: 'fill' };
}

// The cache policy in priority order, with each failing source recorded and
// skipped (D8).
async function readPolicy($) {
  // Claude's Mod loader lists the variables a Mod reads, so each read names
  // its variable literally at the call: `read` makes that one call.
  const environment = async read => {
    try {
      return await read();
    } catch (error) {
      recordFault('policy.env', 'rejected', messageOf(error));
      return undefined;
    }
  };
  if (await environment(() => $.env.get('FORCE_PROMPT_CACHING_5M')) === '1') return { ttl: '5m', source: 'environment' };
  const named = await environment(() => $.env.get('CLAUDE_CODE_PROMPT_CACHE_TTL'));
  if (named === '5m' || named === '1h') return { ttl: named, source: 'environment' };
  let settings = {};
  try {
    settings = await $.settings.read();
  } catch (error) {
    recordFault('policy.settings', 'rejected', messageOf(error));
  }
  if (settings.promptCacheTtl === '5m' || settings.promptCacheTtl === '1h')
    return { ttl: settings.promptCacheTtl, source: 'settings' };
  if (await environment(() => $.env.get('ENABLE_PROMPT_CACHING_1H')) === '1') return { ttl: '1h', source: 'environment' };
  return { ttl: null, source: 'default' };
}

// The request seam (D10): the text's size, then the parser, with one fault for
// the cause and an unreadable request the admission decision then sees.
async function readRequest($) {
  let text;
  try {
    text = await $.fs.read(configuration.request);
  } catch (error) {
    recordFault('request.read', 'rejected', messageOf(error));
    return UNREADABLE;
  }
  if (utf8Length(text) > OBSERVER_FILE_MAX_BYTES) {
    recordFault('request.size', 'too_large', `over ${OBSERVER_FILE_MAX_BYTES} bytes`);
    return UNREADABLE;
  }
  const parsed = parseObserverRequest(text);
  if (parsed.kind === 'unreadable') {
    if (parsed.error instanceof SyntaxError)
      recordFault('request.parse', 'unreadable', 'not valid JSON');
    else
      recordFault('request.validate', 'unreadable', `invalid ${parsed.error.field}`);
    return UNREADABLE;
  }
  return parsed;
}

// A guarded invocation of `command.run`, or of `classic.PreCompact` while no
// command is active (Terms "Guarded invocation"). Only a successful claim acts.
function createInvocation(name, form, trigger) {
  return {
    name,
    form,
    trigger,
    phase: 'open',
    owned: null,
    refusal: null,
    claimDownstream() {
      if (this.phase !== 'open') return false;
      this.phase = 'downstream';
      return true;
    },
    claimAnswer() {
      if (this.phase !== 'open') return false;
      this.phase = 'answered';
      return true;
    },
  };
}

const answerFor = (invocation, text) => invocation.form === 'command' ? { text } : { block: text };
// An invocation is being confirmed when its record is current, running, and
// the one the confirmation window watches.
const beingConfirmed = () => Boolean(confirming) && confirming.open &&
  state.compact === confirming.record && confirming.record.status === 'running';

// One attributed record in the running state.
function attributedRecord(id, preparation, status, reason) {
  return { id, ...(typeof preparation === 'string' ? { preparation } : {}), status,
    revision: state.revision, reason };
}

// An unattributed record (M7: `reason` is never absent).
function unattributedRecord(status, reason) {
  return { id: null, status, revision: state.revision, reason };
}

// Admission's decision (table A). It applies a row and returns whether the
// invocation passes. Its effect on the record is saved by admission.
// Every admission row, and F1, supersedes the current running record (C15)
// and closes the confirmation window (E10).
function supersede() {
  settleCurrent('unknown', SUPERSEDED);
  closeConfirmation();
}

// The cache clock and the ordinary evidence a new admission row starts without.
function clearEvidence() {
  state.cacheRequest = null;
  state.ordinaryEndedAt = null;
  state.ordinaryRevision = null;
}

function decide(invocation, parsed, now) {
  const manual = invocation.trigger !== 'auto';
  supersede();
  const install = (record, refusal) => {
    state.compact = record;
    invocation.owned = record;
    invocation.refusal = refusal;
  };
  if (parsed.kind === 'cancelled' && manual && preparationKey(parsed) !== state.checkedPreparation) {
    // A5 refuses before the clearing, so it leaves the cache clock and the
    // ordinary evidence as they were.
    state.checkedUnknown = false;
    state.checkedPreparation = preparationKey(parsed);
    const record = attributedRecord(parsed.id, parsed.preparation, 'running', null);
    install(record, CANCELLED);
    settle(record, 'failed', RESERVATION_CANCELLED);
    return false;
  }
  // Every other row clears the cache clock and the ordinary evidence.
  clearEvidence();
  if (parsed.kind === 'unreadable') {
    if (manual) {
      install(unattributedRecord('failed', REOPEN), REOPEN);
      return false;
    }
    install(unattributedRecord('running', null), null);
    return true;
  }
  if (parsed.kind !== 'prepared') {
    // A3, A4 and A6.
    state.checkedUnknown = false;
    install(unattributedRecord('running', null), null);
    return true;
  }
  if (!manual) {
    install(unattributedRecord('running', null), null);
    return true;
  }
  if (state.checkedUnknown) {
    install(unattributedRecord('failed', REOPEN), REOPEN);
    recordFault('request.admit', 'checked_unknown', 'checked state unknown', { operation: parsed.request });
    return false;
  }
  const key = preparationKey(parsed.request);
  if (key === state.checkedPreparation) {
    install(unattributedRecord('running', null), null);
    return true;
  }
  if (now === null) {
    // R9-B02: no receipt, so the server ends the operation conservatively.
    install(unattributedRecord('failed', VERIFY), VERIFY);
    return false;
  }
  const request = parsed.request;
  if (request.launchId === state.launchId &&
      typeof request.sessionId === 'string' && request.sessionId.length > 0 &&
      request.sessionId === state.sessionId &&
      typeof request.generation === 'string' && request.generation.length > 0 &&
      request.generation !== state.generation &&
      Number.isInteger(request.revision)) {
    state.checkedPreparation = key;
    const record = attributedRecord(request.id, request.preparation, 'running', null);
    record.refusal = QUERY_RESTARTED_REFUSAL;
    record.prepared = { launchId: request.launchId, generation: request.generation,
      sessionId: request.sessionId, revision: request.revision };
    install(record, QUERY_RESTARTED_REASON);
    settle(record, 'failed', QUERY_RESTARTED_REASON);
    return false;
  }
  let reason = null;
  if (request.launchId !== state.launchId || request.generation !== state.generation ||
      request.sessionId !== state.sessionId) reason = 'Claude session changed';
  else if (request.revision !== state.revision || state.activeTurns.length || state.pendingInputs)
    reason = 'New conversation activity';
  else if (now > request.expiresAt || now < request.preparedAt - CLOCK_STEP_TOLERANCE_MS)
    reason = 'Reservation expired';
  else if (request.requireCache && (request.clockEpoch !== state.clockEpoch ||
      !Number.isFinite(request.cacheDeadline) || now >= request.cacheDeadline - CACHE_DEADLINE_MARGIN_MS))
    reason = 'Cache window passed';
  state.checkedPreparation = key;
  const record = attributedRecord(request.id, request.preparation, 'running', null);
  if (reason) {
    install(record, reason);
    settle(record, 'failed', reason);
    return false;
  }
  install(record, null);
  return true;
}

// The confirmation window (table E). `open` is whether the window is still
// watching; every reading's end clears `inFlight` first (R11-B03).
function closeConfirmation() {
  const window = confirming;
  if (!window) return;
  window.open = false;
  window.poll?.cancel();
  window.cutoff?.cancel();
  confirming = null;
}

function guardTimer($, name, callback, record) {
  try {
    callback();
  } catch (error) {
    // D15: the timer keeps its schedule; nothing else changes. A window's
    // timers name its record.
    recordFault(`timer.${name}`, 'threw', messageOf(error), { operation: record });
    startPersist($);
  }
}

function openConfirmation($, record) {
  const window = { record, open: true, inFlight: false, sawFill: false, poll: null, cutoff: null };
  confirming = window;
  try {
    // Armed first so its callback runs before the poll's at the same time.
    window.cutoff = $.clock.after(CONFIRMATION_WINDOW_MS, () => guardTimer($, 'cutoff', () => {
      if (!window.open) return;
      closeConfirmation();
      // C10: a fill seen but no reset by the limit is a failed compaction; no
      // reading that came back is unknown.
      settle(record, window.sawFill ? 'failed' : 'unknown',
        window.sawFill ? NOT_COMPLETED : NOT_OBSERVED);
      startPersist($);
    }, record));
    window.poll = $.clock.every(CONFIRMATION_READ_INTERVAL_MS, () => guardTimer($, 'poll', () => {
      // E2–E4: start a reading unless one is in flight; the cutoff, armed
      // first, has already cancelled this poll at the limit.
      if (!window.open || window.inFlight) return;
      startReading($, window);
    }, record));
  } catch (error) {
    // D14: the window does not open, and what it armed is cancelled.
    recordFault('confirm.arm', 'threw', messageOf(error), { operation: record });
    window.open = false;
    confirming = null;
    window.cutoff?.cancel();
    window.poll?.cancel();
    settle(record, 'unknown', NOT_OBSERVED);
    startPersist($);
    return;
  }
  startReading($, window);
}

// One reading of the live window. Its outcome is handled here so a held or
// failing reading never escapes as an unhandled rejection.
async function readOnce($, window) {
  let outcome;
  try {
    outcome = usageOutcome(await $.session.usage());
  } catch (error) {
    outcome = { kind: 'rejected', message: messageOf(error) };
  }
  window.inFlight = false;
  if (outcome.kind === 'rejected' || outcome.kind === 'invalid') {
    // E8: in any state, a rejected or unexpected reading is recorded for the
    // window's record; an open window goes on.
    recordFault('confirm.usage', outcome.kind, outcome.message, { operation: window.record });
    startPersist($);
    return;
  }
  // E7: a reset or a fill that ends after the window closed changes nothing.
  if (!window.open) return;
  if (outcome.kind === 'reset') {
    // E5: a reset completes the record and closes the window.
    closeConfirmation();
    settle(window.record, 'completed', null);
    startPersist($);
    return;
  }
  // E6: a fill is evidence for the cutoff; the window goes on.
  window.sawFill = true;
}

function startReading($, window) {
  if (!window.open || window.inFlight) return;
  window.inFlight = true;
  readOnce($, window);
}

// The baseline usage read before a command's downstream (D6, C2–C5), for the
// record the command's admission decided.
async function readBaseline($, record) {
  try {
    const outcome = usageOutcome(await $.session.usage());
    if (outcome.kind === 'fill') return { failed: false, filled: true };
    if (outcome.kind === 'reset') return { failed: false, filled: false };
    recordFault('command.usage', 'invalid', outcome.message, { operation: record });
  } catch (error) {
    recordFault('command.usage', 'rejected', messageOf(error), { operation: record });
  }
  return { failed: true, filled: false };
}

// B6: the command's first call resolved. C2–C5 are first-match; C5 opens the
// confirmation window instead of settling.
function settleCommand($, invocation, active, baseline) {
  const record = invocation.owned;
  if (!record || state.compact !== record || record.status !== 'running') return;
  if (baseline.failed) {
    settle(record, 'unknown', NOT_OBSERVED);
    startPersist($);
  } else if (active.classic) {
    settle(record, 'failed', NOT_COMPLETED);
    startPersist($);
  } else if (!baseline.filled) {
    settle(record, 'unknown', NOT_OBSERVED);
    startPersist($);
  } else {
    openConfirmation($, record);
  }
}

// F (B5, B9): the failure settlement of a guarded invocation. `changed` says
// whether the caller already made a change to save (the catch's fault, B9). A
// failed admission save (B5) requests another only for F's own change (M10).
async function failureSettlement($, e, next, invocation, changed) {
  if (invocation.trigger === 'auto') {
    // F1: without a decision, this compaction is unattributed and supersedes
    // whatever was current, as A1 would.
    if (!invocation.owned) {
      supersede();
      clearEvidence();
      invocation.owned = unattributedRecord('running', null);
      state.compact = invocation.owned;
      changed = true;
    }
    if (!invocation.claimDownstream()) return undefined;
    downstreamRan.add(invocation.owned);
    if (changed) startPersist($);
    return next(e);
  }
  if (!invocation.claimAnswer()) return undefined;
  // F2 (C8): a record admission let pass fails; `settle` leaves a missing or
  // already settled one (a decided refusal) as it is.
  if (settle(invocation.owned, 'failed', VERIFY)) changed = true;
  if (changed) startPersist($);
  return answerFor(invocation, invocation.refusal ?? VERIFY);
}

// B4: the baseline read, the claim, the active command, the first call, then
// B12 and B6/B7.
async function runCommand($, e, next, invocation) {
  const baseline = await readBaseline($, invocation.owned);
  if (invocation.phase !== 'open') {
    startPersist($);
    return undefined;
  }
  if (!invocation.claimDownstream()) return undefined;
  const active = { classic: false, record: invocation.owned };
  command = active;
  if (invocation.owned) downstreamRan.add(invocation.owned);
  // Whether the first call rejected is its own fact: a rejection's reason
  // may be any value, a falsy one included.
  let downstream;
  try {
    downstream = { rejected: false, value: await next(e) };
  } catch (error) {
    downstream = { rejected: true, error };
  }
  // B12: clear the active command only if it is still this one.
  if (command === active) command = null;
  if (downstream.rejected) {
    // B7: the downstream's own error, with the record unknown (C6).
    settle(invocation.owned, 'unknown', NOT_OBSERVED);
    startPersist($);
    throw downstream.error;
  }
  settleCommand($, invocation, active, baseline);
  return downstream.value;
}

// The original continuation of a guarded invocation (B1–B5).
async function guarded($, e, next, invocation) {
  await restore($);
  if (invocation.phase !== 'open') return undefined;
  const seam = await readRequest($);
  if (invocation.phase !== 'open') {
    // B1: the catch answered while this read ran; its fault may be the only
    // change not yet written (a failed save up to now requested no other).
    startPersist($);
    return undefined;
  }
  let now = null;
  try {
    now = await $.clock.now();
  } catch (error) {
    recordFault('request.clock', 'rejected', messageOf(error), { operation: requestIdentity(seam) });
  }
  if (invocation.phase !== 'open') {
    startPersist($);
    return undefined;
  }
  const passes = decide(invocation, seam, now);
  try {
    await save($);
  } catch (error) {
    if (invocation.phase !== 'open') {
      // B1a: the writer recorded a SaveFailed; a failed save requests no other.
      // B1b: a Mod defect is recorded and carried by the next save.
      if (!(error instanceof SaveFailed)) recordFault('save.defect', 'defect', messageOf(error), { operation: invocation.owned });
      return undefined;
    }
    if (!(error instanceof SaveFailed)) throw error;
    // B5: the failure settlement answers.
    return failureSettlement($, e, next, invocation, false);
  }
  // B1c: a save that lands after the answer changes nothing more.
  if (invocation.phase !== 'open') return undefined;
  if (!passes) {
    if (!invocation.claimAnswer()) return undefined;
    return answerFor(invocation, invocation.refusal);
  }
  if (invocation.form === 'command') return runCommand($, e, next, invocation);
  // B3: PreCompact's downstream is its answer.
  if (!invocation.claimDownstream()) return undefined;
  if (invocation.owned) downstreamRan.add(invocation.owned);
  return next(e);
}

// The hook's catch for a guarded invocation (B8–B11).
function guardedCatch($, e, next) {
  const invocation = invocations.get(next);
  recordFault(`hook.${invocation.name}`, 'caught', next.error.message,
    { operation: invocation.owned, called: next.called });
  if (invocation.phase === 'downstream') {
    // B8: the claimer already ran the downstream; this is a cached call.
    settle(invocation.owned, 'unknown', NOT_OBSERVED);
    startPersist($);
    return next(e);
  }
  if (invocation.phase === 'answered') {
    // B10: theoretical, as the runtime does not run the catch after an answer.
    startPersist($);
    return invocation.trigger === 'auto' ? next(e) : answerFor(invocation, invocation.refusal ?? VERIFY);
  }
  // B9: the catch ran before any claim; its fault is a change to save.
  return failureSettlement($, e, next, invocation, true);
}

// N2: a nested PreCompact's catch records its fault and delivers the
// compaction, changing nothing else.
function nestedCatch($, e, next) {
  recordFault('hook.classic.PreCompact', 'caught', next.error.message,
    { operation: nestedCalls.get(next), called: next.called });
  startPersist($);
  return next(e);
}

export function registerObserver(on, config) {
  configuration = config;
  writes = createQueue();
  restored = null;
  pendingReceipts.clear();
  lastReceiptValue.clear();
  confirming = null;
  heartbeat = undefined;
  command = null;
  requestStartedAt = null;
  ordinaryTurnId = null;
  pendingCurrentTurnInputs = 0;
  absorbedCurrentTurnInputs = 0;
  state = {
    version: 1, launchId: configuration.launchId, generation: crypto.randomUUID(),
    sessionId: null, updatedAt: 0, revision: 0, activeTurns: [], pendingInputs: 0,
    ordinaryEndedAt: null, ordinaryRevision: null, cacheRequest: null, transcriptPath: null,
    compact: null, closed: false, clockEpoch: 0,
    // A cancelled request blocks one late plugin /compact. This names the last
    // preparation any /compact was checked against, so each is checked once.
    checkedPreparation: null, checkedUnknown: false,
    // The bounded diagnostics the server reads, with the generation that
    // started their dropped count.
    faults: [], faultsDropped: 0, faultsDroppedSince: null,
  };
  state.faultsDroppedSince = state.generation;

  const isActiveOrdinaryTurn = e => ordinaryTurnId !== null && e.turnId === ordinaryTurnId &&
    state.activeTurns.includes(e.turnId);
  on('session.start', async ($, e, next) => {
    try {
      state.sessionId = await $.session.id();
    } catch (error) {
      // D1: keep the previous session ID (null at first start).
      recordFault('session.id', 'rejected', messageOf(error));
    }
    await persist($);
    heartbeat?.cancel();
    try {
      heartbeat = $.clock.every(HEARTBEAT_MS, () => guardTimer($, 'heartbeat', () => startPersist($)));
    } catch (error) {
      // D13: no heartbeat this generation, and the fault is saved at once.
      recordFault('heartbeat.arm', 'threw', messageOf(error));
      startPersist($);
    }
    return next(e);
  });
  on('session.end', async ($, e, next) => {
    state.closed = true;
    state.cacheRequest = null;
    // C14: the reason is unchanged; the window closes (E10).
    settleCurrent('unknown', state.compact?.reason ?? null);
    closeConfirmation();
    heartbeat?.cancel();
    await persist($);
    return next(e);
  });
  on('prompt.submit', async ($, e, next) => {
    if (!/^\/compact(?:\s|$)/.test(e.text.trim())) {
      state.revision++;
      // These engine deliveries already enter the running main turn. A user's
      // prompt can carry the same turnId while still waiting for its next turn.
      const activeOrdinaryTurn = isActiveOrdinaryTurn(e);
      const delivered = activeOrdinaryTurn && e.wait !== true &&
        ['task-notification', 'peer', 'peer-send-message'].includes(e.origin?.kind);
      if (!e.text.trim().startsWith('/') && !delivered) {
        state.pendingInputs++;
        if (activeOrdinaryTurn && e.origin?.kind === 'sdk')
          pendingCurrentTurnInputs++;
      }
      state.cacheRequest = null;
      state.ordinaryEndedAt = null;
      state.ordinaryRevision = null;
      // C12: a record being confirmed is left to the window.
      if (!beingConfirmed()) settleCurrent('unknown', state.compact?.reason ?? null);
      await persist($);
    }
    return next(e);
  });
  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined && !/^\/compact(?:\s|$)/.test(e.text.trim())) {
      ordinaryTurnId = e.turnId;
      requestStartedAt = null;
      pendingCurrentTurnInputs = 0;
      absorbedCurrentTurnInputs = 0;
      if (state.pendingInputs === 0) state.revision++;
      // Claude can batch several submitted inputs (including task notifications)
      // into one main turn. Child turns and /compact do not consume that batch.
      state.pendingInputs = 0;
    }
    if (!state.activeTurns.includes(e.turnId)) state.activeTurns.push(e.turnId);
    await persist($);
    return next(e);
  });
  on('turn.step', async function* ($, e, next) {
    const main = e.agentId === undefined;
    // C11: a main model request may refill the context, so a reset read from
    // now on cannot be told apart from a /compact that did nothing. The
    // settlement is queued before the hook's clock and policy reads.
    if (main && beingConfirmed()) {
      settleCurrent('unknown', NOT_OBSERVED);
      closeConfirmation();
      startPersist($);
    }
    if (!state.activeTurns.includes(e.turnId)) state.activeTurns.push(e.turnId);
    if (main && e.turnId === ordinaryTurnId) {
      absorbedCurrentTurnInputs += pendingCurrentTurnInputs;
      pendingCurrentTurnInputs = 0;
    }
    let startedAt = null;
    let clockFailed = false;
    try {
      startedAt = await $.clock.now();
    } catch (error) {
      // D4: a main step has no start time; a child step records only the fault.
      recordFault('turn.clock', 'rejected', messageOf(error));
      clockFailed = true;
    }
    const policy = main ? await readPolicy($) : null;
    if (main) {
      requestStartedAt = clockFailed ? null : startedAt;
      state.cacheRequest = null;
    }
    await persist($);
    const epoch = state.clockEpoch;
    const result = yield* next(e);
    if (main && !clockFailed && epoch === state.clockEpoch)
      state.cacheRequest = { startedAt, model: result?.usage?.model ?? null, policy };
    await persist($);
    return result;
  });
  on('turn.complete', async ($, e, next) => {
    state.activeTurns = state.activeTurns.filter(id => id !== e.turnId);
    if (e.agentId === undefined) {
      const ordinaryCompletion = e.turnId === ordinaryTurnId;
      if (e.isAborted || e.reason !== 'answer') state.cacheRequest = null;
      // Without a model-request observation, completion is not a cache clock.
      if (requestStartedAt === null) state.cacheRequest = null;
      if (ordinaryCompletion && !e.isAborted && e.reason === 'answer') {
        state.pendingInputs = Math.max(0, state.pendingInputs - absorbedCurrentTurnInputs);
        try {
          state.ordinaryEndedAt = await $.clock.now();
          state.ordinaryRevision = state.revision;
        } catch (error) {
          // D5: no idle start is recorded from this turn.
          recordFault('turn.clock', 'rejected', messageOf(error));
          state.ordinaryEndedAt = null;
          state.ordinaryRevision = null;
        }
        ordinaryTurnId = null;
      }
      if (ordinaryCompletion) {
        pendingCurrentTurnInputs = 0;
        absorbedCurrentTurnInputs = 0;
      }
    }
    await persist($);
    return next(e);
  });
  on('classic.Stop', async ($, e, next) => {
    const result = await next(e);
    if (e.transcript_path) state.transcriptPath = e.transcript_path;
    await persist($);
    return result;
  });
  on('classic.PostModelSwitch', async ($, e, next) => {
    state.revision++;
    state.cacheRequest = null;
    state.ordinaryEndedAt = null;
    state.ordinaryRevision = null;
    // C13: the reason is unchanged; the window closes (E10).
    settleCurrent('unknown', state.compact?.reason ?? null);
    closeConfirmation();
    await persist($);
    return next(e);
  });
  // Team/Enterprise policy plugins run first and continue classic.* and
  // session.compact past user-tier plugins, so this Mod never sees PreCompact
  // or PostCompact there. command.run reaches every tier and wraps /compact.
  on('classic.PreCompact', async ($, e, next) => {
    // N1: while a command is active, PreCompact is nested, not a guarded
    // invocation; the command owns the operation past B8.
    if (command) {
      nestedCalls.set(next, command.record);
      if (command.record) downstreamRan.add(command.record);
      command.classic = true;
      return next(e);
    }
    const trigger = e.trigger === 'auto' ? 'auto' : 'manual';
    const invocation = createInvocation('classic.PreCompact', 'precompact', trigger);
    invocations.set(next, invocation);
    return guarded($, e, next, invocation);
  }).catch(($, e, next) => nestedCalls.has(next)
    ? nestedCatch($, e, next) : guardedCatch($, e, next));
  on('classic.PostCompact', async ($, e, next) => {
    // C1: only a record whose downstream ran completes here, closing its
    // confirmation window (E10).
    if (downstreamRan.has(state.compact) && settle(state.compact, 'completed', null))
      closeConfirmation();
    await persist($);
    return next(e);
  });
  on('command.run', { command: 'compact' }, async ($, e, next) => {
    const invocation = createInvocation('command.run', 'command', 'manual');
    invocations.set(next, invocation);
    return guarded($, e, next, invocation);
  }).catch(($, e, next) => guardedCatch($, e, next));
}
