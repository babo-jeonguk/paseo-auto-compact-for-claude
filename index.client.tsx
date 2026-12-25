import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { installConversationControls } from "./client/conversation/conversations";
import { createClientReporter, ReporterContext } from "./client/common/report";
import { CompactSettingsScreen } from "./client/settings/settings";
import { clientDefectRpc } from "./shared/rpc";

export default function contribute(client: PluginClientContext) {
  const report = createClientReporter(input => client.rpc(clientDefectRpc, input));
  const stopSettings = client.addSettingsScreen({
    id: "automation",
    title: "Settings",
    icon: "Minimize2",
    Component: (props: PluginSurfaceProps) => (
      <ReporterContext.Provider value={report}>
        <CompactSettingsScreen {...props} />
      </ReporterContext.Provider>
    ),
  });
  const stopConversations = installConversationControls(client, report);
  return async () => {
    await stopConversations();
    await stopSettings();
  };
}
