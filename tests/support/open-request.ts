import type { PluginSessionOpenRequest } from "@getpaseo/plugin/server";

// A complete session-open request for the Claude conversation "a", as Paseo
// hands it to the open hook. Paseo 0.21 added `capabilities`, which older SDK
// types do not know: the request is built as a plain value and typed on
// return, so it carries the field under every SDK the checks run with.
// Paseo offers tools, appended instructions and MCP servers only to an
// interactive open, so a history open carries them switched off.
export function claudeOpenRequest(cwd: string, changes: {
  purpose?: PluginSessionOpenRequest["purpose"]; labels?: Record<string, string>; env?: Record<string, string>;
} = {}): PluginSessionOpenRequest {
  const purpose = changes.purpose ?? "interactive";
  const interactive = purpose === "interactive";
  const request = {
    agentId: "a", workspaceId: "w", provider: "claude", purpose, reason: "create" as const,
    cwd, title: "Conversation", labels: changes.labels ?? {}, metadata: {}, background: false,
    tools: [], mcpServers: {}, env: changes.env ?? {},
    capabilities: { tools: interactive, disabledTools: [], appendSystemPrompt: interactive, mcpServers: interactive },
  };
  return request;
}
