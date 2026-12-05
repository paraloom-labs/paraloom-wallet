// Failed-unlock brute-force state for the Unlock screen (paraloom-core
// #1783). Stored in `chrome.storage.local` under its own key — NOT in React
// component state — so closing and reopening the popup cannot reset the
// attempt counter or the lockout deadline. The popup (and its `setTimeout`s)
// dies when it closes; storage survives it. `lockedUntil` is a wall-clock ms
// timestamp; `attempts` resets to 0 when a lockout starts, so a fresh 5
// attempts begin once the deadline passes.
//
// Kept in its own module (rather than `secure.ts`) so it has no dependency on
// the crypto/key-management chain: `secure.ts` pulls in the prover WASM,
// which vitest cannot load, and this state needs no crypto at all.
export interface UnlockLockoutState {
  attempts: number
  lockedUntil: number
}

const LOCKOUT_KEY = "paraloom_unlock_lockout"

export async function getUnlockLockout(): Promise<UnlockLockoutState> {
  const result = await chrome.storage.local.get(LOCKOUT_KEY)
  const state = result[LOCKOUT_KEY] as UnlockLockoutState | undefined
  return {
    attempts: state?.attempts ?? 0,
    lockedUntil: state?.lockedUntil ?? 0
  }
}

export async function setUnlockLockout(state: UnlockLockoutState): Promise<void> {
  await chrome.storage.local.set({ [LOCKOUT_KEY]: state })
}

export async function clearUnlockLockout(): Promise<void> {
  await chrome.storage.local.remove(LOCKOUT_KEY)
}
