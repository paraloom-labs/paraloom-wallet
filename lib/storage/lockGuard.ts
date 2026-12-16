// Popup-side auto-lock enforcement and live storage-change sync (#337).
//
// The background service worker locks the wallet after `autoLockMinutes` by
// setting `paraloom_wallet.locked = true` in `chrome.storage.local` and
// clearing `paraloom_session` in `chrome.storage.session`. Without this module,
// an already-open popup window kept decrypted keys in its Zustand store and
// executed deposits/withdrawals/transfers past the idle threshold.

import {
  getAutoLockMinutes,
  isWalletLocked,
  setLockState,
  type WalletStorage
} from "~lib/storage/secure"
import {
  clearSession,
  getLastActivity,
  loadSession,
  recordActivity
} from "~lib/storage/session"
import { useWalletStore } from "~lib/store/walletStore"

const WALLET_STORAGE_KEY = "paraloom_wallet"
const SESSION_KEY = "paraloom_session"

/**
 * Verifies that the wallet is still unlocked, has an active decrypted session,
 * and has not exceeded its idle `autoLockMinutes` threshold.
 *
 * - On failure (locked, missing session, or idle timeout exceeded): enforces
 *   `setLockState(true)`, clears the session, wipes the in-memory Zustand
 *   wallet store (`useWalletStore.getState().lock()`), and returns `false`.
 * - On success: refreshes `lastActivity` (when `refreshActivity` is true) and
 *   returns `true`.
 */
export async function enforceUnlockedSession(
  now = Date.now(),
  refreshActivity = true
): Promise<boolean> {
  const locked = await isWalletLocked()
  if (locked) {
    useWalletStore.getState().lock()
    return false
  }

  const session = await loadSession()
  if (!session) {
    await setLockState(true)
    useWalletStore.getState().lock()
    return false
  }

  const last = await getLastActivity()
  const minutes = await getAutoLockMinutes()
  if (last !== null && now - last >= minutes * 60 * 1000) {
    await setLockState(true)
    await clearSession()
    useWalletStore.getState().lock()
    return false
  }

  if (refreshActivity) {
    await recordActivity(now)
  }
  return true
}

/**
 * Subscribes to `chrome.storage.onChanged` so an open popup window immediately
 * wipes its in-memory keys and transitions to the lock screen the instant the
 * background worker auto-locks (or another popup locks the wallet).
 */
export function subscribeToLockChanges(onLocked: () => void): () => void {
  const onChanged = chrome.storage?.onChanged
  if (!onChanged) return () => {}

  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string
  ) => {
    if (areaName === "local" && WALLET_STORAGE_KEY in changes) {
      const next = changes[WALLET_STORAGE_KEY].newValue as
        | WalletStorage
        | undefined
      if (!next || next.locked) {
        useWalletStore.getState().lock()
        onLocked()
      }
      return
    }
    if (areaName === "session" && SESSION_KEY in changes) {
      if (changes[SESSION_KEY].newValue === undefined) {
        useWalletStore.getState().lock()
        onLocked()
      }
    }
  }

  onChanged.addListener(listener)
  return () => onChanged.removeListener(listener)
}
