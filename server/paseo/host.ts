import type { PluginHookPayload, PluginHookResult, PluginHandlerContext, PluginHooks } from "@getpaseo/plugin/server";
import type { PluginRpcContract, PluginSubscriptionContract, RpcInput, RpcOutput,
  SubscriptionEvent, SubscriptionInput } from "@getpaseo/plugin";
import type { SettingsDefinition } from "@getpaseo/plugin";
import type { ZodType } from "zod";
import type { PluginSettings } from "@getpaseo/plugin/server";
import type { SettingsSchema } from "../../shared/settings";

// The SDK's handler-context API, which is what the host gives a plugin. The
// gateway and the entry use only a part of it; these types are that part, so a
// test can stand in for the host without a full Paseo client. They are
// supertypes of the SDK's own: the SDK context still assigns to them.
type Paseo = PluginHandlerContext["paseo"];
type SdkAgentHandle = ReturnType<Paseo["agents"]["ref"]>;
type SdkAgent = NonNullable<Awaited<ReturnType<SdkAgentHandle["refresh"]>>>["agent"];
type SdkPersistence = NonNullable<SdkAgent["persistence"]>;
type SdkTimelineSubscription = ReturnType<SdkAgentHandle["timeline"]["subscribe"]>;

// What reading a conversation's agent yields: the fields the gateway reads,
// with the SDK's types. The snapshot carries many more.
export type GatewayAgent = Pick<SdkAgent, "id" | "provider" | "cwd" | "title" | "labels" | "status" |
  "activeTurn" | "pendingPermissions" | "lastUsage" | "lastUserMessageAt" | "archivedAt" | "internal" |
  "background" | "providerUnavailable" | "attentionReason"> & {
  persistence?: Pick<SdkPersistence, "sessionId"> | null;
};

export type GatewayAgentRefetch = { agent: GatewayAgent };

// The one timeline item field the gateway compares, from any item the host
// sends: its type, and the status, trigger and message ID a compaction or a
// command carries.
export type TimelineItem = { type: string; status?: string; trigger?: string; clientMessageId?: string };

// A history page as the gateway reads it. `retirements` is not in the SDK's
// 0.16.2 timeline payload; the gateway reads it only when the host sends it.
export type GatewayTimelinePage = {
  entries: Array<{ turnId?: string | null; item: TimelineItem }>;
  agent?: { persistence?: Pick<SdkPersistence, "sessionId"> | null } | null;
  retirements?: unknown;
};

// One live event from the conversation's timeline stream: its type plus the
// item and turn an attempt attributes, or, for an `error`, Paseo's message.
// Other event types carry none of these.
export type GatewayTimelineEvent = {
  agentId: string;
  event: { type: string; turnId?: string | null; item?: TimelineItem; error?: string };
};

export type GatewayTimelineSubscription = Pick<SdkTimelineSubscription, "ready" | "release">;

export type GatewayAgentHandle = {
  refresh(): Promise<GatewayAgentRefetch | null>;
  send(text: string, options: { messageId: string }): Promise<void>;
  timeline: {
    refetch(options?: { limit?: number }): Promise<GatewayTimelinePage>;
    subscribe(handler: (event: GatewayTimelineEvent) => void): GatewayTimelineSubscription;
  };
  // Not in the SDK's 0.16.2 handle.
  readonly queue?: { list(): Promise<{ readonly items: readonly { readonly held: boolean }[] }> };
};

// The Paseo API the gateway and the entry call. The compile-time proof below
// checks it stays a supertype of the SDK's handler context.
export type GatewayPaseo = {
  config: { get(): Promise<{ config: { providers: Record<string, unknown> } }> };
  providers: { snapshot(): Promise<{ entries: Array<{ provider: string; label?: string | null }> }> };
  agents: {
    list(options?: { filter?: { includeBackground?: boolean }; page?: { limit?: number; cursor?: string } }):
      Promise<{ entries: Array<{ agent: GatewayAgent }>; pageInfo: { hasMore: boolean; nextCursor?: string | null } }>;
    ref(agent: string): GatewayAgentHandle;
  };
};

export type HandlerContext = { paseo: GatewayPaseo };
export type HookContext = { paseo: GatewayPaseo; signal?: AbortSignal };

// The eight hooks the plugin registers. A hook handler takes its own payload,
// so a new hook fails the type check here before it reaches the host.
export type HookName = "agent.turn.before" | "agent.turn.after" | "agent.permission.before" |
  "agent.permission.after" | "agent.archive.after" | "agent.close.after" | "agent.create.after" |
  "agent.open.before";

// One handler per hook, keyed as the SDK keys its own handlers (every hook),
// so the SDK's addHook assigns to ServerHost's and a generic name still picks
// that hook's handler. The plugin registers only the hooks in HookName.
export type HookHandlers = {
  [Name in keyof PluginHooks]: (event: PluginHookPayload<Name>, context: HookContext) => Promise<PluginHookResult<Name>>;
};
export type HookHandler<Name extends HookName> = HookHandlers[Name];

export type RpcHandler<Contract extends PluginRpcContract> = (
  input: RpcInput<Contract>,
  context: HandlerContext,
) => RpcOutput<Contract> | Promise<RpcOutput<Contract>>;

export type SubscriptionHandler<Contract extends PluginSubscriptionContract> = (
  input: SubscriptionInput<Contract>,
  context: HandlerContext & { push(event: SubscriptionEvent<Contract>): Promise<void>; signal: AbortSignal },
) => void | Promise<void>;

// The settings definition the plugin registers; its values are the ones the
// fake returns, so a partial test needs no settings schema of its own.
export type HostSettings = PluginSettings<typeof SettingsSchema>;

export interface ServerHost {
  registerSettings(definition: SettingsDefinition<typeof SettingsSchema>): HostSettings;
  addHook<Name extends HookName>(name: Name, handler: HookHandler<Name>): () => void;
  handle<InputSchema extends ZodType, EventSchema extends ZodType>(
    contract: PluginSubscriptionContract<InputSchema, EventSchema>,
    handler: SubscriptionHandler<PluginSubscriptionContract<InputSchema, EventSchema>>,
  ): void;
  handle<InputSchema extends ZodType, OutputSchema extends ZodType>(
    contract: PluginRpcContract<InputSchema, OutputSchema>,
    handler: RpcHandler<PluginRpcContract<InputSchema, OutputSchema>>,
  ): void;
}

// The server context the SDK gives a plugin; `contribute`'s `satisfies` check
// in index.server.ts proves it assigns to ServerHost.
