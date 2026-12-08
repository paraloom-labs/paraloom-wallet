// Durable brute-force protection for the Unlock screen (#1783).
//
// The 5-attempts / 30-second lockout originally lived only in React
// component state, so closing and reopening the popup remounted the
// screen with the counter at zero and the setTimeout that cleared the
// lockout died with the popup — guesses through the popup were
// effectively unlimited. This module persists the failed-attempt state
// in `chrome.storage.local` so the lockout survives popup reopen.
//
// Storage shape: a single record `{ attempts: number, lockedUntil: number }`
// where both fields are epoch milliseconds/counts written by the popup.
// `lockedUntil` is an absolute deadline, so a service-worker or browser
// restart mid-lockout cannot resurrect the unlocked state.

const STORAGE_KEY = "paraloom.unlockLockout"

export interface UnlockLockoutState {
  /** Consecutive failed attempts since the last successful unlock. */
  attempts: number
  /** Epoch ms until which unlock is locked out; 0 when not locked. */
  lockedUntil: number
}

const EMPTY: UnlockLockoutState = { attempts: 0, lockedUntil: 0 }

interface ChromeLike {
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>
      set(items: Record<string, unknown>): Promise<void>
    }
  }
}

function chromeApi(): ChromeLike | null {
  const c = (globalThis as unknown as { chrome?: ChromeLike }).chrome
  return c?.storage?.local ? c : null
}

function sane(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

/** Read the persisted lockout state; malformed or missing reads yield 0/0. */
export async function loadUnlockLockout(): Promise<UnlockLockoutState> {
  const chrome = chromeApi()
  if (!chrome) return { ...EMPTY }
  const stored = await chrome.storage.local.get(STORAGE_KEY)
  const rec = stored[STORAGE_KEY]
  if (!rec || typeof rec !== "object") return { ...EMPTY }
  const { attempts, lockedUntil } = rec as Record<string, unknown>
  return {
    attempts: sane(attempts) ? attempts : 0,
    lockedUntil: sane(lockedUntil) ? lockedUntil : 0
  }
}

/** Persist the lockout state (failed attempt, new lockout, or reset). */
export async function saveUnlockLockout(state: UnlockLockoutState): Promise<void> {
  const chrome = chromeApi()
  if (!chrome) return
  await chrome.storage.local.set({ [STORAGE_KEY]: { ...state } })
}
