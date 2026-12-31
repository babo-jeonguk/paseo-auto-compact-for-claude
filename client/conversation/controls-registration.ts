import type { QueryClient } from "@tanstack/react-query";
import type { Denied } from "../common/access";
import type { ClientReport } from "../common/report";
import { sessionKey } from "../sync/query-keys";
import { createCommandCallbacks, type Notices } from "./command-callbacks";
import type { SessionStatus } from "./session-state";

type Controls = {
  queryClient: QueryClient; hostId: string; agentId: string; toast: Notices; report: ClientReport;
  setConfirmRevision: (revision: null) => void;
  setCompactOperationId: (id: string | null) => void;
};

// One registration of a conversation's controls. What it read, the requests
// sent from it and what is told of them are its own: none shows in a
// registration that replaces it.
export interface ControlsRegistration {
  readonly id: string;
  // The key its status is cached under.
  statusKey(hostId: string, agentId: string): ReturnType<typeof sessionKey>;
  // What its controls do once a command has ended. That can be after the
  // registration was removed, with another one's controls on screen: from then
  // on nothing is told through `toast`.
  commands(controls: Controls): ReturnType<typeof createCommandCallbacks>;
}

// Registers controls with the host through `add`, which returns the host's
// handle. The handle returned here ends the registration before the host's;
// closing the popover does not end it.
export function registerControls(id: string, add: (own: ControlsRegistration) => { remove(): void }): { remove(): void } {
  let removed = false;
  const statusKey = (hostId: string, agentId: string) => sessionKey(hostId, agentId, id);
  const button = add({
    id,
    statusKey,
    commands: ({ queryClient, hostId, agentId, toast, ...rest }) => createCommandCallbacks({
      ...rest,
      setStatus: change => { queryClient.setQueryData<SessionStatus | Denied>(statusKey(hostId, agentId), change); },
      notices: {
        show(message, options) { if (!removed) toast.show(message, options); },
        error(message) { if (!removed) toast.error(message); },
      },
    }),
  });
  return {
    remove() {
      removed = true;
      button.remove();
    },
  };
}
