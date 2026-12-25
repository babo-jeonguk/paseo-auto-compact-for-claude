import type {
  PluginButtonIconProps,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { ActivityIndicator, AppState } from "react-native";
import { useEffect } from "react";
import { hostFailed, hostReconnected, onHostReconnected, onSessionRecovered, surfaceActive } from "../common/cadence";
import { ConversationControls, useConversation } from "./conversation";
import { PILL_TITLE } from "./controls";
import type { DiscoveredAgent } from "../sync/directory-read";
import { installDiscovery } from "../sync/discovery";
import { ReporterContext, type ClientReport } from "../common/report";
import { onSurfaceChange } from "../common/surface";
import { systemClockTimers } from "../common/clock";

export function installConversationControls(client: PluginClientContext, report: ClientReport) {
  function register(agent: DiscoveredAgent, workspaceId: string): { remove(): void } {
    let registration: PluginButtonRegistration | undefined;
    function StatusIcon(props: PluginButtonIconProps) {
      const state = useConversation(props.host.id, agent.id, discovery.subscribe);
      useEffect(() => {
        registration?.update({
          label: state.presentation?.pill,
        });
      }, [state.presentation?.pill]);
      return state.loading ? <ActivityIndicator size="small" color={props.color} />
        : <Icon name="Minimize2" size={props.size} color={props.color} />;
    }
    registration = client.addComposerPill({
      id: `conversation-${agent.id}`,
      workspaceId,
      agentId: agent.id,
      button: {
        title: PILL_TITLE,
        icon: (props) => (
          <ReporterContext.Provider value={report}><StatusIcon {...props} /></ReporterContext.Provider>
        ),
        behavior: {
          kind: "popover",
          Content: (props) => (
            <ReporterContext.Provider value={report}>
              <ConversationControls
                {...props}
                agentId={agent.id}
                subscribe={discovery.subscribe}
                onSettings={() => {
                  props.close();
                  client.openSettings("automation");
                }}
              />
            </ReporterContext.Provider>
          ),
        },
      },
    });
    return registration;
  }

  const discovery = installDiscovery({
    paseo: client.paseo,
    register,
    surface: { active: surfaceActive(AppState.currentState), onChange: onSurfaceChange },
    signals: { hostFailed, hostReconnected, onHostReconnected, onSessionRecovered },
    timers: systemClockTimers,
    report,
  });
  return discovery.stop;
}
