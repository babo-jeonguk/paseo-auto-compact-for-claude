import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { changes } from "./changes.ts";
import { present } from "./present.ts";

const stamp = "2026-01-01T00:00:00.000Z";

export const agent = (id, fields = {}) => ({
  id, provider: "claude", cwd: "/project", workspaceId: "w", status: "idle",
  createdAt: stamp, updatedAt: stamp, lastUserMessageAt: null, model: null,
  capabilities: { supportsStreaming: true, supportsSessionPersistence: true, supportsDynamicModes: false,
    supportsMcpServers: false, supportsReasoningStream: true, supportsToolInvocations: true },
  currentModeId: null, availableModes: [], pendingPermissions: [], persistence: null, title: id,
  labels: {}, ...fields,
});

const project = {
  projectKey: "project", projectName: "Project",
  checkout: { cwd: "/project", isGit: false, currentBranch: null, remoteUrl: null,
    isPaseoOwnedWorktree: false, mainRepoRoot: null },
};

// The SDK parses the daemon's frames and owns the requests, routes and subscription lifetimes.
export function agentDirectory(scope, { holdInitialConfig = false, afterStreamRelease } = {}) {
  const signal = changes();
  const requests = [];
  const releases = [];
  const pendingReleases = new Set();
  const sdkErrors = [];
  const configs = [];
  const connections = [];
  let holdRelease = false;
  let providers = {}, configRefused = false;

  const client = new DaemonClient({
    url: "ws://127.0.0.1:6767/ws", clientId: "agent-directory-test",
    reconnect: { enabled: false },
    logger: { trace() {}, debug() {}, info() {}, warn() {}, error({ err }) {
      if (err) {
        sdkErrors.push(err);
        signal.changed();
      }
    } },
    transportFactory: () => {
      const events = new Map();
      const listen = event => listener => {
        events.set(event, listener);
        if (event === "open") queueMicrotask(listener);
        return () => events.delete(event);
      };
      const emit = (type, payload) => events.get("message")?.(JSON.stringify({
        type: "session", message: { type, payload },
      }), false);
      connections.push({ emit, disconnect: () => events.get("close")?.({ code: 1001, reason: "test disconnect" }) });
      return {
        onOpen: listen("open"), onClose: listen("close"), onMessage: listen("message"), onError: listen("error"),
        close() {},
        send(frame) {
          const outbound = JSON.parse(frame);
          if (outbound.type === "hello") {
            queueMicrotask(() => emit("status", { status: "server_info", serverId: "directory-host",
              features: { ownedSubscriptions: true, backgroundWorkspaces: true, backgroundAgents: true } }));
            return;
          }
          const message = outbound.message;
          if (message?.type === "get_daemon_config_request") {
            const finish = () => configRefused ? emit("rpc_error", {
              requestId: message.requestId, requestType: message.type, code: "access_denied", error: "Not allowed",
            }) : emit("get_daemon_config_response", {
              requestId: message.requestId, config: { mcp: { injectIntoAgents: false }, providers },
            });
            configs.push(finish);
            signal.changed();
            if (!holdInitialConfig || configs.length > 1) queueMicrotask(finish);
          }
          if (message?.type === "fetch_agents_request") {
            requests.push({ ...message, emit });
            signal.changed();
          }
          if (message?.type === "subscription.release.request") {
            const { requestId, subscriptionId } = message;
            const finish = () => {
              pendingReleases.delete(finish);
              emit("subscription.release.response", { requestId, subscriptionId });
            };
            pendingReleases.add(finish);
            releases.push({ subscriptionId, finish });
            signal.changed();
            if (!holdRelease) queueMicrotask(finish);
          }
        },
      };
    },
  });
  // close() ends the SDK's own handshake, request and heartbeat timers.
  let paseo;
  scope.defer(async () => {
    await client.close();
    await paseo?.dispose();
  });
  paseo = createPaseoApi(client);

  function finishReleases() {
    holdRelease = false;
    for (const finish of pendingReleases) finish();
  }

  const latest = () => present(connections.at(-1), "transport connection");
  // A test can hold the release seen by Discovery after the real SDK has
  // finished with the wire. This lets the test close the SDK and drain work
  // while the release promise it handed to Discovery is still outstanding.
  const agents = afterStreamRelease ? {
    ...paseo.agents,
    async list(options) {
      const answer = await paseo.agents.list(options);
      if (!answer.subscription) return answer;
      const { subscription } = answer;
      return { ...answer, subscription: {
        ...subscription,
        get subscriptionId() { return subscription.subscriptionId; },
        async release() {
          await subscription.release();
          await afterStreamRelease();
        },
      } };
    },
  } : paseo.agents;
  return {
    paseo: { ...paseo, agents }, sdkErrors, requests, releases, connect: () => client.connect(), disconnect: () => latest().disconnect(),
    close: () => client.close(),
    sdkFailed: () => signal.until(() => sdkErrors.length > 0),
    setProviders: next => { providers = next; },
    // Paseo refuses the configuration to an account that may only read conversations.
    refuseConfig: (refused = true) => { configRefused = refused; },
    async initialConfig() {
      await signal.until(() => configs.length > 0);
      return present(configs[0], "initial config request");
    },
    holdReleases: () => { holdRelease = true; }, finishReleases,
    async list(index) {
      await signal.until(() => requests.length > index);
      return present(requests[index], "agent list request");
    },
    async release(index) {
      await signal.until(() => releases.length > index);
      return present(releases[index], "subscription release request");
    },
    page(request, agents, { subscriptionId, nextCursor = null, hasMore = nextCursor !== null } = {}) {
      request.emit("fetch_agents_response", {
        requestId: request.requestId, subscriptionId, entries: agents.map(agent => ({ agent, project })),
        pageInfo: { hasMore, nextCursor, prevCursor: null },
      });
    },
    failList(request, code = "directory_unavailable") {
      request.emit("rpc_error", {
        requestId: request.requestId, requestType: request.type, code,
        error: "Directory unavailable",
      });
    },
    upsert(subscriptionId, agent) { latest().emit("agent_update", { subscriptionId, kind: "upsert", agent }); },
    remove(subscriptionId, agentId) { latest().emit("agent_update", { subscriptionId, kind: "remove", agentId }); },
  };
}
