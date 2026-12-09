import assert from "node:assert/strict";
import { test } from "node:test";
import type { ModFault } from "../shared/observer";
import { cleanupScope, type ScopeContext } from "../tests/support/scope";
import { testReporter } from "../tests/support/report";
import { anInstanceOf } from "../tests/support/same";
import { createModFaultIntake, type ModFaultSnapshot } from "./mod-faults";
import { ObserverFaultRecordInvalid, ObserverModFault, ObserverModFaultsDropped } from "./model";

// The Mod fault intake (design table I): each fault a ledger carries is
// reported once per launch and fault ID, each growth of the dropped count once
// per the generation that started it, and an invalid fault list once per
// launch, whatever order and however often the ledger is read.

const SUBJECT = "conversation agent-1";

function intake(t: ScopeContext) {
  const scope = cleanupScope(t);
  const reporter = testReporter(scope);
  return { reporter, faults: createModFaultIntake({ reporter }) };
}

const fault = (id: string, fields: Partial<ModFault> = {}): ModFault => ({
  id, generation: "generation-1", at: 1_000, stage: "request.read", kind: "rejected",
  message: "EACCES: permission denied", ...fields,
});

const snapshot = (fields: Partial<ModFaultSnapshot> = {}): ModFaultSnapshot => ({
  launchId: "launch-1", generation: "generation-1", faults: [], faultsDropped: 0,
  faultsDroppedSince: null, invalid: false, ...fields,
});

test("I3: a fault the launch has not reported is reported with what it names", (t) => {
  const { reporter, faults } = intake(t);
  faults.take(SUBJECT, snapshot({
    generation: "generation-2",
    faults: [fault("fault-1", { operationId: "operation-1", preparation: "preparation-1", called: false })],
  }));
  reporter.assertReports([{ subject: SUBJECT, error: anInstanceOf(ObserverModFault, {
    launchId: "launch-1", generation: "generation-1", faultId: "fault-1", stage: "request.read",
    kind: "rejected", at: 1_000, operationId: "operation-1", preparation: "preparation-1", called: false,
  }) }], "the fault's own generation, not the ledger's");
  const [{ error }] = reporter.reports;
  assert.ok(error instanceof ObserverModFault);
  for (const part of ["launch-1", "request.read", "rejected", "EACCES: permission denied", "fault-1", "called: false"])
    assert.ok(error.message.includes(part), `the message names ${part}`);
});

test("I3: the same fault under two launches, and two faults alike but for their ID, are told apart", (t) => {
  const { reporter, faults } = intake(t);
  faults.take(SUBJECT, snapshot({ faults: [fault("fault-1"), fault("fault-2")] }));
  faults.take(SUBJECT, snapshot({ launchId: "launch-2", faults: [fault("fault-1")] }));
  const messages = reporter.reports.map(({ error }) => error instanceof Error ? error.message : "");
  assert.equal(new Set(messages).size, 3, "each report has its own message, so the reporter keeps each");
  reporter.assertReported(all => all.length, 3);
});

test("I2: a fault reported for the launch is not reported again, by a repeated, overlapping or older read", (t) => {
  const { reporter, faults } = intake(t);
  const newer = snapshot({ faults: [fault("fault-1"), fault("fault-2")] });
  const older = snapshot({ faults: [fault("fault-1")] });
  faults.take(SUBJECT, newer);
  faults.take(SUBJECT, newer);
  faults.take(SUBJECT, older);
  reporter.assertReported(all => all.map(({ error }) => error instanceof ObserverModFault ? error.faultId : null),
    ["fault-1", "fault-2"]);
});

test("I4: a dropped count above the highest reported for its generation is reported with the increase and the total", (t) => {
  const { reporter, faults } = intake(t);
  faults.take(SUBJECT, snapshot({ faultsDropped: 2, faultsDroppedSince: "generation-1" }));
  faults.take(SUBJECT, snapshot({ faultsDropped: 5, faultsDroppedSince: "generation-1" }));
  reporter.assertReports([
    { subject: SUBJECT, error: anInstanceOf(ObserverModFaultsDropped,
      { launchId: "launch-1", since: "generation-1", increase: 2, total: 2 }) },
    { subject: SUBJECT, error: anInstanceOf(ObserverModFaultsDropped,
      { launchId: "launch-1", since: "generation-1", increase: 3, total: 5 }) },
  ]);
});

test("I5: a dropped count not above the highest reported, as an older read gives, reports nothing", (t) => {
  const { reporter, faults } = intake(t);
  faults.take(SUBJECT, snapshot({ faultsDropped: 5, faultsDroppedSince: "generation-1" }));
  faults.take(SUBJECT, snapshot({ faultsDropped: 5, faultsDroppedSince: "generation-1" }));
  faults.take(SUBJECT, snapshot({ faultsDropped: 3, faultsDroppedSince: "generation-1" }));
  faults.take(SUBJECT, snapshot());
  reporter.assertReported(all => all.length, 1);
});

test("I4: a count another generation started is its own, so its first drops are reported", (t) => {
  const { reporter, faults } = intake(t);
  faults.take(SUBJECT, snapshot({ faultsDropped: 5, faultsDroppedSince: "generation-1" }));
  faults.take(SUBJECT, snapshot({ generation: "generation-2", faultsDropped: 1, faultsDroppedSince: "generation-2" }));
  reporter.assertReported(all => all.map(({ error }) => error instanceof ObserverModFaultsDropped
    ? [error.since, error.increase, error.total] : null), [["generation-1", 5, 5], ["generation-2", 1, 1]]);
});

test("I6 and I7: an invalid fault list is reported once for the launch, whether the server or the Mod found it", (t) => {
  const { reporter, faults } = intake(t);
  faults.take(SUBJECT, snapshot({ invalid: true }));
  faults.take(SUBJECT, snapshot({ invalid: true }));
  faults.take(SUBJECT, snapshot({ faults: [fault("fault-1", { stage: "restore.faults", kind: "invalid_faults" })] }));
  faults.take(SUBJECT, snapshot({ launchId: "launch-2",
    faults: [fault("fault-2", { stage: "restore.faults", kind: "invalid_faults" })] }));
  faults.take(SUBJECT, snapshot({ launchId: "launch-2", invalid: true }));
  reporter.assertReports([
    { subject: SUBJECT, error: anInstanceOf(ObserverFaultRecordInvalid, { launchId: "launch-1" }) },
    { subject: SUBJECT, error: anInstanceOf(ObserverFaultRecordInvalid, { launchId: "launch-2" }) },
  ], "an invalid_faults fault is the invalid-record report, not a fault report");
});

test("I8 and I1: a launch pruning removed is forgotten, and a later read of it reports nothing", (t) => {
  const { reporter, faults } = intake(t);
  faults.take(SUBJECT, snapshot({ faults: [fault("fault-1")] }));
  reporter.assertReported(all => all.length, 1);
  faults.forget("launch-1");
  faults.take(SUBJECT, snapshot({ faults: [fault("fault-1"), fault("fault-2")], faultsDropped: 1,
    faultsDroppedSince: "generation-1", invalid: true }));
  faults.take("observer folder 0123", snapshot({ faults: [fault("fault-3")] }));
  reporter.assertReported(all => all.length, 1, "a delayed read of a removed launch reports nothing");
});
