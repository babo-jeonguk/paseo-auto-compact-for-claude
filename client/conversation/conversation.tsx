import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import {
  useRpc,
  useSettings,
  type PluginButtonContentProps,
} from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/react-native";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import {
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { operationRowStatus, operationPending, compactRpc, operationRpc, sessionRpc, skipRpc, toggleRpc, undoSkipRpc } from "../../shared/rpc";
import { compactSettings } from "../../shared/settings";
import { accessDenied, hostDisconnected } from "../../shared/host";
import { tokenLabel } from "../common/format";
import { isDenied, readOrDenied, type Denied } from "../common/access";
import { operationKey, sessionKey } from "../sync/query-keys";
import { afterCommand, commandFailureText, commandNotice, compactCompletionNotice, compactOutcomeNotice,
  compactReasonText, compactReplyOutcome, controlsModel, conversationStatus,
  type SessionStatus, type StatusMemory } from "./session-state";
import { compactSubmissions } from "./compact-submission";
import { sessionFailures, sessionPollDelay } from "../common/cadence";
import { createOperationLookup, readFollowed } from "./operation-lookup";
import { sharedClock } from "../common/clock";
import { useConversationChanges } from "../sync/state-events";
import { useClockRender, useSurfaceActive } from "../common/surface";
import { Toggle } from "./toggle";
import { bindAgentStatus } from "../sync/agent-status";
import type { AgentChanges } from "../sync/discovery";
import { useReport } from "../common/report";
import { CONTROL_IDS } from "./controls";

// The host's own rejection of an RPC call, kept as its cause so the one error
// path can tell it from this client's own failure and report what the host said.
class HostRejection extends Error {
  override readonly name = "HostRejection";
  constructor(cause: unknown) {
    super("The host rejected the call", { cause });
  }
}

const refused = (error: unknown): boolean => error instanceof HostRejection && accessDenied(error.cause);

// Only the host's call is inside this: its rejection becomes a HostRejection,
// while anything else that fails in the mutation stays this client's own.
async function hostCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new HostRejection(error);
  }
}

export function useConversation(hostId: string, agentId: string, subscribe: AgentChanges) {
  const read = useRpc(sessionRpc);
  const settings = useSettings(compactSettings);
  const queryClient = useQueryClient();
  const report = useReport();
  const key = useMemo(() => sessionKey(hostId, agentId), [hostId, agentId]);
  const active = useSurfaceActive();
  const failures = useMemo(() => sessionFailures(key.join(":")), [key]);
  useConversationChanges({ hostId, agentId });
  const query = useQuery({
    queryKey: key,
    queryFn: async () => {
      try {
        const result = await readOrDenied(() => read({ agentId }));
        // A refused read is repeated no more often than a failed one.
        failures.record(isDenied(result) ? "failure" : "success");
        return result;
      } catch (error) {
        failures.record("failure");
        throw error;
      }
    },
    refetchInterval: () => sessionPollDelay({ active, failures: failures.count() }),
    retry: false,
  });
  const mutations = useIsMutating({ mutationKey: key });
  const previousActive = useRef(active);
  const memory = useRef<StatusMemory>({ previous: null, pendingSince: null });
  useEffect(() => {
    if (active && !previousActive.current) {
      failures.record("focus");
      // Time spent hidden is not a failed refresh: restart the grace window.
      memory.current = { ...memory.current, pendingSince: null };
      queryClient.invalidateQueries({ queryKey: key }).catch((error: unknown) => {
        report("conversation status", error);
      });
      sharedClock.notify();
    }
    previousActive.current = active;
  }, [active, queryClient, key, failures, report]);
  const now = sharedClock.now();
  useEffect(
    () => bindAgentStatus(subscribe, queryClient, { hostId, agentId }, report),
    [subscribe, agentId, hostId, queryClient, report]
  );
  const status = conversationStatus(query, settings, mutations > 0, memory.current, now);
  memory.current = status.memory;
  useClockRender(at => status.nextAt(at, memory.current));
  return { row: status.row, query, settings, ready: status.ready, denied: status.denied, access: status.access, presentation: status.presentation,
    description: status.description, loading: status.loading, mutations, now, active };
}

export function ConversationControls({
  agentId,
  host,
  theme,
  layout,
  subscribe,
  onSettings,
}: PluginButtonContentProps & { agentId: string; subscribe: AgentChanges; onSettings(): void }) {
  const state = useConversation(host.id, agentId, subscribe);
  const { row, query, settings, ready, presentation, access } = state;
  // What the account may do is unknown until the first status answer: its
  // controls show, disabled.
  const mayWrite = access?.write !== false;
  const queryClient = useQueryClient();
  const toast = useToast();
  const report = useReport();
  const toggle = useRpc(toggleRpc), skip = useRpc(skipRpc), compact = useRpc(compactRpc);
  const undoSkip = useRpc(undoSkipRpc);
  const readOperation = useRpc(operationRpc);
  const key = useMemo(() => sessionKey(host.id, agentId), [host.id, agentId]);
  const [confirmRevision, setConfirmRevision] = useState<string | null>(null);
  const [compactOperationId, setCompactOperationId] = useState<string | null>(
    () => compactSubmissions.get(host.id, agentId)?.operationId ?? null);
  const [lookups] = useState(createOperationLookup);
  const lookup = lookups.follow(compactOperationId, row?.activeOperation, state.now);
  const trackedId = lookup.id;
  const readTracked = async () => trackedId === null ? { operation: null }
    : readFollowed(queryClient, key, () => readOperation({ operationId: trackedId, agentId }));
  const operationQuery = useQuery({
    queryKey: operationKey(host.id, agentId, trackedId),
    queryFn: readTracked,
    enabled: trackedId !== null,
    refetchInterval: query => lookup.pollDelay(query.state.data?.operation, state.active,
      sessionFailures(key.join(":")).count(), sharedClock.now()),
    retry: false,
  });
  const tracked = operationQuery.data?.operation;
  const operation = state.denied ? undefined : tracked ?? row?.activeOperation ?? row?.latestOperation;
  const endedOperationId = tracked && !operationPending(tracked) ? tracked.id : null;
  const lookupExpired = lookup.timing(tracked, state.now).expired;
  useClockRender(at => lookup.timing(operationQuery.data?.operation, at).nextAt);
  useEffect(() => {
    setCompactOperationId(compactSubmissions.get(host.id, agentId)?.operationId ?? null);
  }, [host.id, agentId]);
  useEffect(() => setConfirmRevision(null), [row?.revision]);
  useEffect(() => {
    if (endedOperationId === null) return;
    queryClient.invalidateQueries({ queryKey: key }).catch((error: unknown) => {
      report("conversation controls", error);
    });
  }, [endedOperationId, key, queryClient, report]);

  const controls = controlsModel({
    row, presentation, ready, mutating: state.mutations > 0, now: state.now, operation: operation ?? null,
    trackedId, lookupExpired, queryError: query.isError, queryPending: query.isPending,
  });

  const action = useMutation({
    mutationKey: key,
    mutationFn: async (input:
      | { kind: "toggle"; enabled: boolean }
      | { kind: "skip"; revision: string }
      | { kind: "undo-skip"; revision: string; skipId: string }
      | { kind: "compact"; revision: string }
    ) => {
      // Prevent a pre-mutation poll from overwriting the acknowledged result.
      await queryClient.cancelQueries({ queryKey: key });
      const started = queryClient.getQueryData<SessionStatus | Denied>(key);
      if (input.kind === "toggle") {
        const result = await hostCall(() => toggle({ agentId, enabled: input.enabled }));
        return { kind: input.kind, result, started } as const;
      }
      if (input.kind === "skip") {
        const result = await hostCall(() => skip({ agentId, revision: input.revision }));
        return { kind: input.kind, result, started } as const;
      }
      if (input.kind === "undo-skip") {
        const result = await hostCall(() => undoSkip({ agentId, revision: input.revision, skipId: input.skipId }));
        return { kind: input.kind, result, started } as const;
      }
      const submission = compactSubmissions.prepare(host.id, {
        agentId, revision: input.revision, target: row?.target,
      });
      setCompactOperationId(submission.operationId);
      const result = await hostCall(() => compact(submission));
      compactSubmissions.acknowledge(host.id, agentId, submission.operationId);
      return { kind: input.kind, ...result } as const;
    },
    onSuccess: (result) => {
      if (result.kind === "compact") {
        setConfirmRevision(null);
        const outcome = compactReplyOutcome(result);
        if (outcome.status === "running") {
          setCompactOperationId(result.operationId);
          toast.show("Compaction requested");
          return;
        }
        setCompactOperationId(null);
        const notice = compactOutcomeNotice(outcome) ?? { variant: "error", message: compactReasonText(undefined) };
        if (notice.variant === "success") toast.show(notice.message, { variant: "success" });
        else toast.error(notice.message);
        return;
      }
      // The server's row, changed or refused alike: the component builds none.
      queryClient.setQueryData<SessionStatus | Denied>(key, cached => afterCommand(cached, result.started, result.result.row));
      const notice = commandNotice(result.kind, result.result);
      if (!notice) return;
      if (notice.variant === "success") toast.show(notice.message);
      else toast.error(notice.message);
    },
    onError: (error, input) => {
      const host = error instanceof HostRejection ? error.cause : null;
      if (!(host !== null && hostDisconnected(host))) report("conversation controls", host ?? error);
      if (refused(error)) toast.error(commandFailureText(input.kind, true));
      else if (input.kind === "compact") toast.show("Request status unconfirmed. Checking compaction status.");
      else toast.error(commandFailureText(input.kind));
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: key }).catch((error: unknown) => {
        report("conversation controls", error);
      });
    },
  });
  const operationId = operation?.id ?? null;
  const operationStatus = operation ? operationRowStatus(operation) : null;
  const resultCode = operation?.result?.code;
  const resultReason = operation?.result?.reason;
  const { reset: resetAction, isPending: actionPending, isError: actionFailed } = action;
  const actionKind = action.variables?.kind;
  useEffect(() => {
    if (operationId !== null && operationId === compactOperationId) {
      compactSubmissions.acknowledge(host.id, agentId, operationId);
      if (actionFailed && actionKind === "compact") resetAction();
    }
    if (actionPending) return;
    const notice = compactCompletionNotice(operationId === null || operationStatus === null ? null : {
      operationId,
      status: operationStatus,
      code: resultCode,
      reason: resultReason,
    }, compactOperationId);
    if (!notice) return;
    setCompactOperationId(null);
    if (notice.variant === "success") toast.show(notice.message, { variant: "success" });
    else toast.error(notice.message);
  }, [compactOperationId, operationId, operationStatus, resultCode, resultReason, toast, host.id, agentId, resetAction,
    actionPending, actionFailed, actionKind]);
  const { colors } = theme;
  const textStyle = { color: colors.foreground, fontSize: 14 };
  const mutedStyle = { color: colors.foregroundMuted, fontSize: 13, lineHeight: 19 };
  const buttonStyle = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    justifyContent: "center" as const,
    gap: 6,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 6,
    paddingVertical: 9,
    paddingHorizontal: 12,
  };
  const button = (label: string, onPress: () => void, isDisabled = false, icon?: string, testID?: string) => (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [buttonStyle,
        { opacity: isDisabled ? 0.4 : 1, backgroundColor: pressed ? colors.surface2 : "transparent" }]}
    >
      {icon ? <Icon name={icon} size={14} color={colors.foreground} /> : null}
      <Text style={textStyle}>{label}</Text>
    </Pressable>
  );
  const automaticOff = settings.status === "ready" &&
    (!settings.values.enabled || !!row && settings.values.disabledProviders.includes(row.provider));
  // The host's own scroll view: Paseo 0.20 bounds the popover and the compact
  // sheet without scrolling them, and registers only this view with the sheet.
  // It fills the bounded height without collapsing a short body, and on
  // earlier hosts, which scroll the popover themselves, it is content-sized.
  return (
    <ScrollView testID={`compact-conversation-${agentId}`} style={{ flexGrow: 1, flexShrink: 1, minHeight: 0, width: "100%", maxWidth: 360 }}
      contentContainerStyle={{ padding: 16, gap: 16 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text testID={CONTROL_IDS.header} style={{ ...textStyle, fontSize: layout.compact ? 14 : 16, fontWeight: "600" }} accessibilityRole="header">{state.presentation?.label ?? "Auto Compact"}</Text>
          <Text style={mutedStyle}>{state.description}</Text>
        </View>
        {state.loading ? <ActivityIndicator size="small" color={colors.foregroundMuted} /> : null}
      </View>
      {row?.tokens != null && settings.status === "ready"
        ? <Text style={mutedStyle}>{tokenLabel(row.tokens)} / {tokenLabel(settings.values.threshold)} context tokens</Text> : null}
      {!mayWrite && !state.denied ? <Text testID={CONTROL_IDS.readOnly} style={mutedStyle}>
        You can view this conversation’s compaction. Changing it needs write access.
      </Text> : null}
      {mayWrite ? <View style={{ flexDirection: "row", alignItems: "center", gap: 16 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={textStyle}>Auto compact this conversation</Text>
          {automaticOff ? <Text style={mutedStyle}>Also enable automation in Settings.</Text> : null}
        </View>
        <Toggle testID={CONTROL_IDS.toggle} theme={theme} value={row?.enabled ?? false} disabled={controls.locked}
          accessibilityLabel="Auto compact this conversation"
          onValueChange={(enabled) => action.mutate({ kind: "toggle", enabled })} />
      </View> : null}
      {action.isError && action.variables ? <Text accessibilityRole="alert" style={{ ...mutedStyle, color: colors.statusDanger }}>
        {commandFailureText(action.variables.kind, refused(action.error))}
      </Text> : null}
      {lookupExpired && !(action.isError && action.variables?.kind === "compact")
        ? <Text accessibilityRole="alert" style={{ ...mutedStyle, color: colors.statusDanger }}>
          {commandFailureText("compact")}
        </Text> : null}
      {controls.lastCompaction ? <Text style={mutedStyle}>{controls.lastCompaction}</Text> : null}
      {mayWrite ? button("Skip this time", () => {
        const skip = controls.skip;
        if (skip === null) return;
        action.mutate({ kind: "skip", revision: skip.revision });
      }, controls.locked || controls.skip === null, "SkipForward", CONTROL_IDS.skip) : null}
      {mayWrite && controls.undo ? <View style={{ gap: 6 }}>
        {button("Undo skip", () => {
          const undo = controls.undo;
          if (undo === null) return;
          action.mutate({ kind: "undo-skip", revision: undo.revision, skipId: undo.skipId });
        }, controls.locked, "Undo2", CONTROL_IDS.undoSkip)}
        <Text style={mutedStyle}>Restores the skipped schedule.</Text>
      </View> : null}
      {controls.undoGone ? <Text style={mutedStyle}>This skip can no longer be undone.</Text> : null}
      {mayWrite ? <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingTop: 16 }}>
      {confirmRevision && confirmRevision === row?.revision ? <View style={{ gap: 10 }}>
        <Text style={textStyle}>Compact this conversation? Older messages will be summarized.</Text>
        <Text style={mutedStyle}>Keep this conversation idle until compaction finishes.</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          {button("Confirm compact", () => action.mutate({ kind: "compact", revision: confirmRevision }), controls.locked, undefined, CONTROL_IDS.confirmCompact)}
          {button("Cancel", () => setConfirmRevision(null), state.mutations > 0)}
        </View>
      </View> : button("Compact now", () => {
        const compactNow = controls.compactNow;
        if (compactNow === null) return;
        setConfirmRevision(compactNow.revision);
      }, controls.locked || controls.compactNow === null, "Minimize2", CONTROL_IDS.compactNow)}
      </View> : null}
      {controls.refresh ? button("Refresh status", () => {
        const refresh = controls.refresh;
        if (refresh === null) return;
        lookup.restart(sharedClock.now());
        if (refresh.operation) {
          operationQuery.refetch().catch((error: unknown) => {
            report("conversation controls", error);
          });
        }
        query.refetch().catch((error: unknown) => {
          report("conversation controls", error);
        });
        settings.reload().catch((error: unknown) => {
          report("conversation controls", error);
        });
      }, query.isFetching, "RefreshCw") : null}
      {button("Settings", onSettings, false, "Settings2")}
    </ScrollView>
  );
}
