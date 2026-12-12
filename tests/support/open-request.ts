import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";

// A complete session-open request for the Claude conversation "a", as Paseo
// hands it to the open hook. Paseo 0.21 added `capabilities`, which older SDK
// types do not know: the request is built as a plain value and typed on
// return, so it carries the field under every SDK the checks run with.
export function claudeOpenRequest(cwd: string, changes: {
  labels?: Record<string, string>; env?: Record<string, string>;
} = {}): PluginSessionOpenRequest {
  const request = {
    agentId: "a", workspaceId: "w", provider: "claude", purpose: "interactive" as const, reason: "create" as const,
    cwd, title: "Conversation", labels: {}, metadata: {}, background: false, tools: [], mcpServers: {}, env: {},
    capabilities: { tools: true, disabledTools: [], appendSystemPrompt: true, mcpServers: true },
    ...changes,
  };
  return request;
}
