import { beforeEach, describe, expect, it } from "vitest"

import {
  clearUnlockLockout,
  getUnlockLockout,
  setUnlockLockout
} from "../lib/storage/unlockLockout"
import { installFakeChrome } from "./support/chromeStorage"

// Regression tests for paraloom-core #1783: the Unlock screen's 5-attempt
// lockout lived only in React component state, so closing and reopening the
// popup reset the counter to zero and password guesses were effectively
// unlimited. The counter and lockout deadline now live in
// chrome.storage.local, which survives the popup closing. These tests assert
// the persistence contract the fix relies on: a fresh read after a write
// (the popup-reopen case) still sees the attempts and the deadline.
describe("unlock lockout persistence (#1783)", () => {
  beforeEach(() => {
    installFakeChrome()
  })

  it("starts with zero attempts and no lockout", async () => {
    expect(await getUnlockLockout()).toEqual({ attempts: 0, lockedUntil: 0 })
  })

  it("failed attempts survive a fresh read (popup reopen)", async () => {
    await setUnlockLockout({ attempts: 3, lockedUntil: 0 })
    // A reopened popup reads state from storage, not from component state.
    expect(await getUnlockLockout()).toEqual({ attempts: 3, lockedUntil: 0 })
    await setUnlockLockout({ attempts: 4, lockedUntil: 0 })
    expect(await getUnlockLockout()).toEqual({ attempts: 4, lockedUntil: 0 })
  })

  it("a lockout deadline survives a fresh read (popup reopen)", async () => {
    const deadline = Date.now() + 30_000
    await setUnlockLockout({ attempts: 0, lockedUntil: deadline })
    const state = await getUnlockLockout()
    expect(state.attempts).toBe(0)
    expect(state.lockedUntil).toBe(deadline)
    // The deadline is still in the future after the "reopen".
    expect(state.lockedUntil).toBeGreaterThan(Date.now())
  })

  it("a successful unlock clears the persisted state", async () => {
    await setUnlockLockout({ attempts: 4, lockedUntil: 0 })
    await clearUnlockLockout()
    expect(await getUnlockLockout()).toEqual({ attempts: 0, lockedUntil: 0 })
  })

  it("lockout state is stored under its own key, apart from the wallet", async () => {
    const chrome = installFakeChrome()
    await setUnlockLockout({ attempts: 2, lockedUntil: 0 })
    expect(chrome.storage.local.raw).toEqual({
      paraloom_unlock_lockout: { attempts: 2, lockedUntil: 0 }
    })
  })
})
