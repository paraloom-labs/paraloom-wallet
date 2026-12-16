import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("~lib/crypto/keyManagement", () => ({
  encryptSeedPhrase: vi.fn(),
  KDF_VERSION_SCRYPT: 2
}))

import { enforceUnlockedSession, subscribeToLockChanges } from "~lib/storage/lockGuard"
import {
  clearSession,
  getLastActivity,
  recordActivity,
  saveSession
} from "~lib/storage/session"
import { isWalletLocked, setAutoLockMinutes, setLockState } from "~lib/storage/secure"
import { useWalletStore } from "~lib/store/walletStore"
import type { WalletKeyPair } from "~lib/crypto/keyManagement"
import { installFakeChrome, type FakeChrome } from "./support/chromeStorage"

function sampleKeyPair(): WalletKeyPair {
  return {
    publicKey: new Uint8Array(32).fill(1),
    secretKey: new Uint8Array(64).fill(2),
    shieldedAddress: "paraloom1" + "a".repeat(136),
    boxPublicKey: new Uint8Array(32).fill(3),
    boxSecretKey: new Uint8Array(32).fill(4),
    spendPrivkey: new Uint8Array(32).fill(5)
  }
}

type StorageChangeListener = (
  changes: Record<string, chrome.storage.StorageChange>,
  areaName: string
) => void

let chromeFake: FakeChrome
let listeners: StorageChangeListener[]

beforeEach(async () => {
  chromeFake = installFakeChrome()
  listeners = []
  ;(chromeFake.storage as unknown as Record<string, unknown>).onChanged = {
    addListener(fn: StorageChangeListener) {
      listeners.push(fn)
    },
    removeListener(fn: StorageChangeListener) {
      listeners = listeners.filter((l) => l !== fn)
    }
  }

  const kp = sampleKeyPair()
  await chromeFake.storage.local.set({
    paraloom_wallet: {
      wallet: { encryptedData: {}, address: kp.shieldedAddress, createdAt: 1 },
      locked: false,
      autoLockMinutes: 15
    }
  })
  await saveSession({
    wallet: kp,
    accounts: [],
    currentAccountIndex: 0,
    seedPhrase: "abandon ".repeat(11) + "about"
  })
  useWalletStore.getState().unlock(kp, "abandon ".repeat(11) + "about")
})

describe("popup auto-lock guard & storage sync (#337)", () => {
  it("allows unlocked active sessions and refreshes lastActivity", async () => {
    const t0 = 1_700_000_000_000
    await recordActivity(t0)

    const ok = await enforceUnlockedSession(t0 + 5 * 60_000)
    expect(ok).toBe(true)
    expect(useWalletStore.getState().locked).toBe(false)
    expect(useWalletStore.getState().wallet).not.toBeNull()
    expect(await getLastActivity()).toBe(t0 + 5 * 60_000)
  })

  it("locks storage, clears session, and wipes Zustand keys when idle threshold has elapsed", async () => {
    const t0 = 1_700_000_000_000
    await setAutoLockMinutes(15)
    await recordActivity(t0)

    const ok = await enforceUnlockedSession(t0 + 15 * 60_000)
    expect(ok).toBe(false)
    expect(await isWalletLocked()).toBe(true)
    expect(await getLastActivity()).toBeNull()
    expect(useWalletStore.getState().locked).toBe(true)
    expect(useWalletStore.getState().wallet).toBeNull()
    expect(useWalletStore.getState().seedPhrase).toBeNull()
  })

  it("rejects and wipes in-memory keys if background already set locked=true", async () => {
    await setLockState(true)

    const ok = await enforceUnlockedSession()
    expect(ok).toBe(false)
    expect(useWalletStore.getState().locked).toBe(true)
    expect(useWalletStore.getState().wallet).toBeNull()
  })

  it("rejects, sets locked=true, and wipes in-memory keys if session was cleared", async () => {
    await clearSession()

    const ok = await enforceUnlockedSession()
    expect(ok).toBe(false)
    expect(await isWalletLocked()).toBe(true)
    expect(useWalletStore.getState().locked).toBe(true)
    expect(useWalletStore.getState().wallet).toBeNull()
  })

  it("immediately locks open popup when storage.onChanged reports local locked=true or cleared session", () => {
    const onLocked = vi.fn()
    const unsub = subscribeToLockChanges(onLocked)

    // Case 1: background sets paraloom_wallet.locked = true
    listeners.forEach((fn) =>
      fn(
        {
          paraloom_wallet: {
            oldValue: { locked: false },
            newValue: { locked: true }
          }
        },
        "local"
      )
    )
    expect(onLocked).toHaveBeenCalledTimes(1)
    expect(useWalletStore.getState().locked).toBe(true)
    expect(useWalletStore.getState().wallet).toBeNull()

    // Re-unlock store and test Case 2: background clears paraloom_session
    useWalletStore.getState().unlock(sampleKeyPair(), "seed")
    listeners.forEach((fn) =>
      fn(
        {
          paraloom_session: {
            oldValue: { wallet: {} },
            newValue: undefined
          }
        },
        "session"
      )
    )
    expect(onLocked).toHaveBeenCalledTimes(2)
    expect(useWalletStore.getState().locked).toBe(true)
    expect(useWalletStore.getState().wallet).toBeNull()

    unsub()
    expect(listeners).toHaveLength(0)
  })
})
