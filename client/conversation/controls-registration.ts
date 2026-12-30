// What the controls tell the user about their requests: the host's toast.
export interface Notices {
  show(message: string, options?: { variant?: "success" }): void;
  error(message: string): void;
}

// One registration of a conversation's controls. What it read, the requests
// sent from it and what is told of them are its own: none shows in a
// registration that replaces it.
export interface ControlsRegistration {
  readonly id: string;
  // Tells through `toast` until the registration is removed. A request can end
  // after that, when another registration's controls may be on screen.
  notices(toast: Notices): Notices;
  // The registration's end: nothing more is told once `remove` starts.
  // Closing its popover is not the end.
  removing(remove: () => void): { remove(): void };
}

export function createControlsRegistration(id: string): ControlsRegistration {
  let removed = false;
  return {
    id,
    notices: toast => ({
      show(message, options) { if (!removed) toast.show(message, options); },
      error(message) { if (!removed) toast.error(message); },
    }),
    removing: remove => ({
      remove() {
        removed = true;
        remove();
      },
    }),
  };
}
