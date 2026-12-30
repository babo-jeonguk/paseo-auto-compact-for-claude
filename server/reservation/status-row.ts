import { knownBlockedReason, operationFinished, operationPending, SESSION_RESUME_REQUIRED, type Blocked, type BlockedReason,
  type ClosedHistory, type Row } from "../../shared/rpc";
import type { Settings } from "../../shared/settings";
import { OBSERVER_FAULT, observerFaulted, targetOf, terminal, type Gateway, type Observation,
  type State } from "../state/model";
import { publicOperation } from "../state/operation-identity";
import { dueAt } from "../compaction/policy";
import type { createReservationSkips } from "./reservation-skips";

// What a conversation's screen shows of its reservation, its compactions and
// its session: the one place their precedence is decided. It reads and saves
// nothing. `gateway` and `skips` answer by their own clocks, so each is asked
// only where its answer counts.
export function statusRow(agent: Observation, state: State, config: Settings | null,
  gateway: Pick<Gateway, "readiness">, skips: Pick<ReturnType<typeof createReservationSkips>, "row">): Row {
  const job = state.jobs.find((job) => job.agentId === agent.agentId);
  const operations = state.operations.filter(operation => operation.agentId === agent.agentId);
  const latestOperation = operations.at(-1) ?? null;
  const activeOperation = operations.find(operationPending) ?? null;
  const linkedOperation = activeOperation ?? operations.find(entry => entry.id === job?.operationId);
  // The observer's own read failed; a status row says so unless a compaction
  // is running, which keeps its own explanation.
  const observerFault = observerFaulted(agent.observer);
  const enabled = !state.disabled.includes(agent.agentId);
  let status: Row["status"] = "blocked";
  let detail = "Waiting for an observed ordinary turn to finish";
  let reason: BlockedReason | undefined = "waiting_for_turn";
  const block = (blocked: Blocked) => { status = "blocked"; detail = blocked.detail; reason = blocked.reason; };
  if (
    job &&
    (job.revision === agent.revision ||
      terminal(job) ||
      job.status === "running")
  ) {
    status = job.status;
    detail = job.detail;
    reason = knownBlockedReason(job.blockedReason);
  }
  if (
    status === "scheduled" ||
    status === "blocked" ||
    status === "disabled" ||
    status === "busy" ||
    (observerFault && !activeOperation &&
      (status === "expired" || status === "skipped" || status === "completed"))
  ) {
    if (!config) {
      block({ reason: "settings_unreadable", detail: "Settings unreadable" });
    } else if (observerFault) {
      block(OBSERVER_FAULT);
    } else if (agent.tokens === null) {
      block({ reason: "context_usage_unknown", detail: "Context usage unknown; no compaction will be sent" });
    } else if (
      !config.enabled ||
      !enabled ||
      config.disabledProviders.includes(agent.provider)
    ) {
      status = "disabled";
      detail = "Automation off";
    } else if (!agent.idle) {
      status = "busy";
      detail = "Session running or waiting for permission";
    } else if (agent.resumeRequired) {
      block({ reason: "resume_required", detail: SESSION_RESUME_REQUIRED });
    } else if (gateway.readiness) {
      // The observation already holds what was read, so this reads nothing.
      const blocked = gateway.readiness(agent, job && config ? dueAt(job.endedAt, config) : undefined);
      if (blocked) block(blocked);
    }
  }
  if (!agent.idle && status !== "running") {
    status = "busy";
    detail = "Session running or waiting for permission";
  }
  if (activeOperation) {
    status = "running";
    detail = "Waiting for completed compaction boundary";
  }
  if (status === 'scheduled' && agent.cache) {
    const { ttlMinutes, source } = agent.cache;
    detail += `; ${ttlMinutes}-minute cache ${source === 'default' ? 'assumed (TTL unavailable)' : `from ${source}`}`;
  }
  // The row carries what the screen shows. The observer's reading stays on
  // the server: a fault in it can hold a file system error and its path.
  const shown: Observation = { ...agent };
  delete shown.observer;
  return {
    ...shown,
    enabled,
    target: targetOf(agent),
    activeOperation: activeOperation ? publicOperation(activeOperation) : null,
    latestOperation: latestOperation ? publicOperation(latestOperation) : null,
    ...skips.row(job, agent, config, status, activeOperation !== null),
    dueAt:
      !activeOperation && job &&
      config &&
      job.revision === agent.revision &&
      !terminal(job) &&
      job.status !== "running"
        ? dueAt(job.endedAt, config)
        : null,
    status,
    detail,
    ...(status === "blocked" && reason ? { blockedReason: reason } : {}),
    operationId: linkedOperation ? publicOperation(linkedOperation).id : job?.operationId ?? null,
  };
}

// What a closed conversation's screen shows instead of a row.
export function closedHistory(agentId: string, state: State): ClosedHistory {
  const last = state.operations.filter(operationFinished).findLast(operation => operation.agentId === agentId);
  if (!last) return { last: null };
  const { code, reason } = last.result ?? {};
  return { last: { state: last.state, ...(code === undefined ? {} : { code }), ...(reason === undefined ? {} : { reason }) } };
}
