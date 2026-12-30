import { accessDenied } from "../../shared/host";

// What a screen says to an account Paseo refuses.
export const NO_ACCESS = "You don’t have access to these controls.";

// Paseo refused this account a read. As the read's answer it takes the place
// of whatever was read before, so a later failure cannot bring that back: only
// a read that succeeds does.
export type Denied = Readonly<{ denied: true }>;
const DENIED: Denied = { denied: true };

export const isDenied = (answer: object | undefined): answer is Denied => answer !== undefined && "denied" in answer;

export async function readOrDenied<T extends object>(read: () => Promise<T>): Promise<T | Denied> {
  try {
    return await read();
  } catch (error) {
    if (accessDenied(error)) return DENIED;
    throw error;
  }
}
