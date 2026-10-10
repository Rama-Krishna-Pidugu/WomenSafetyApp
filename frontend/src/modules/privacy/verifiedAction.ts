/**
 * Holds one action that must only run after the user passes face verification.
 * The screen stores the action and navigates to the face-verification route; that route calls
 * runVerifiedAction() on success and cancelVerifiedAction() on failure (nothing runs).
 */
type Action = () => Promise<void> | void;

let pending: Action | null = null;

export function setVerifiedAction(action: Action): void {
  pending = action;
}

export function hasVerifiedAction(): boolean {
  return pending !== null;
}

export async function runVerifiedAction(): Promise<void> {
  const action = pending;
  pending = null;
  if (action) await action();
}

export function cancelVerifiedAction(): void {
  pending = null;
}
