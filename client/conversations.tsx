import type {
  PluginButtonIconProps,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { ActivityIndicator, AppState } from "react-native";
import { useEffect } from "react";
import { hostFailed, hostReconnected, onSessionRecovered, surfaceActive } from "./cadence";
import { ConversationControls, useConversation } from "./conversation";
import { installDiscovery, type DiscoveredAgent } from "./discovery";
import { ReporterContext, type ClientReport } from "./report";
import { onSurfaceChange } from "./surface";
import { pillLabel } from "./session-state";
import { systemClockTimers } from "./clock";

export function installConversationControls(client: PluginClientContext, report: ClientReport) {
  function register(agent: DiscoveredAgent, workspaceId: string): { remove(): void } {
    let registration: PluginButtonRegistration | undefined;
    function StatusIcon(props: PluginButtonIconProps) {
      const state = useConversation(props.host.id, agent.id);
      useEffect(() => {
        registration?.update({
          label: pillLabel(state.status),
        });
      }, [state.status]);
      return state.loading ? <ActivityIndicator size="small" color={props.color} />
        : <Icon name="Minimize2" size={props.size} color={props.color} />;
    }
    registration = client.addComposerPill({
      id: `conversation-${agent.id}`,
      workspaceId,
      agentId: agent.id,
      button: {
        title: "Auto Compact",
        icon: StatusIcon,
        behavior: {
          kind: "popover",
          Content: (props) => (
            <ReporterContext.Provider value={report}>
              <ConversationControls
                {...props}
                agentId={agent.id}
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

  return installDiscovery({
    paseo: client.paseo,
    register,
    surface: { active: surfaceActive(AppState.currentState), onChange: onSurfaceChange },
    signals: { hostFailed, hostReconnected, onSessionRecovered },
    timers: systemClockTimers,
    report,
  }).stop;
}
