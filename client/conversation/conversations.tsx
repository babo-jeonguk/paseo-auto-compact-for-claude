import type {
  PluginButtonIconProps,
  PluginButtonRegistration,
  PluginClientContext,
} from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { ActivityIndicator, AppState } from "react-native";
import { useEffect } from "react";
import { hostFailed, hostReconnected, onHostReconnected, onSessionRecovered, surfaceActive } from "../common/cadence";
import { ConversationControls, ConversationHistory, useClosedConversation, useConversation } from "./conversation";
import { registerControls } from "./controls-registration";
import { PILL_TITLE } from "./controls";
import { randomOperationId } from "./operation-id";
import type { ConversationMode } from "../../shared/eligibility";
import type { DiscoveredAgent } from "../sync/directory-read";
import { installDiscovery } from "../sync/discovery";
import { ReporterContext, type ClientReport } from "../common/report";
import { onSurfaceChange } from "../common/surface";
import { systemClockTimers } from "../common/clock";

export function installConversationControls(client: PluginClientContext, report: ClientReport) {
  function register(agent: DiscoveredAgent, workspaceId: string, mode: ConversationMode): { remove(): void } {
    return registerControls(randomOperationId(), own => {
      const useStatus = mode === "closed" ? useClosedConversation : useConversation;
      let button: PluginButtonRegistration | undefined;
      function StatusIcon(props: PluginButtonIconProps) {
        const state = useStatus({ hostId: props.host.id, agentId: agent.id, subscribe: discovery.subscribe,
          registration: own });
        useEffect(() => {
          button?.update({
            label: state.presentation?.pill,
          });
        }, [state.presentation?.pill]);
        return state.loading ? <ActivityIndicator size="small" color={props.color} />
          : <Icon name="Minimize2" size={props.size} color={props.color} />;
      }
      button = client.addComposerPill({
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
                {mode === "closed" ? <ConversationHistory
                  {...props}
                  agentId={agent.id}
                  subscribe={discovery.subscribe}
                  registration={own}
                /> : <ConversationControls
                  {...props}
                  agentId={agent.id}
                  subscribe={discovery.subscribe}
                  registration={own}
                  onSettings={() => {
                    props.close();
                    client.openSettings("automation");
                  }}
                />}
              </ReporterContext.Provider>
            ),
          },
        },
      });
      return button;
    });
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
