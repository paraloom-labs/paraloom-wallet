import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  loadUnlockLockout,
  saveUnlockLockout
} from "../lib/storage/unlockLockout"
import { installFakeChrome, type FakeChrome } from "./support/chromeStorage"

// #1783: the Unlock screen's 5-attempt / 30s lockout must survive the
// popup being closed and reopened. The durable state lives in
// `chrome.storage.local`; these tests pin the storage contract the
// component relies on — absolute deadline, malformed-read hardening,
// and reset-on-success.

describe("unlockLockout persistence (#1783)", () => {
  let chrome: FakeChrome

  beforeEach(() => {
    chrome = installFakeChrome()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it("defaults to zero attempts and no lockout on a fresh install", async () => {
    const state = await loadUnlockLockout()
    expect(state).toEqual({ attempts: 0, lockedUntil: 0 })
  })

  it("round-trips a persisted lockout across a simulated popup remount", async () => {
    // Popup #1: two wrong guesses, then the fifth guess locks out.
    await saveUnlockLockout({ attempts: 2, lockedUntil: 0 })
    const deadline = Date.now() + 30_000
    await saveUnlockLockout({ attempts: 0, lockedUntil: deadline })

    // Popup reopens (fresh component, same storage): the deadline is
    // absolute, so the lockout is still in effect.
    const state = await loadUnlockLockout()
    expect(state.lockedUntil).toBe(deadline)
    expect(state.lockedUntil).toBeGreaterThan(Date.now())
    expect(state.attempts).toBe(0)
  })

  it("treats a mid-lockout reopen as still locked (no silent reset)", async () => {
    // Simulate the browser/service worker having been closed mid-lockout:
    // the persisted deadline is in the future, so a remounted component
    // must observe it rather than starting from zero.
    await saveUnlockLockout({ attempts: 0, lockedUntil: Date.now() + 15_000 })
    const state = await loadUnlockLockout()
    expect(Date.now()).toBeLessThan(state.lockedUntil)
  })

  it("a successful unlock clears the persisted state", async () => {
    await saveUnlockLockout({ attempts: 4, lockedUntil: Date.now() + 30_000 })
    await saveUnlockLockout({ attempts: 0, lockedUntil: 0 })
    const state = await loadUnlockLockout()
    expect(state).toEqual({ attempts: 0, lockedUntil: 0 })
  })

  it("reads malformed storage as the empty state instead of NaN", async () => {
    await chrome.storage.local.set({
      "paraloom.unlockLockout": { attempts: "five", lockedUntil: null }
    })
    const state = await loadUnlockLockout()
    expect(state).toEqual({ attempts: 0, lockedUntil: 0 })
  })

  it("ignores negative or infinite persisted numbers", async () => {
    await chrome.storage.local.set({
      "paraloom.unlockLockout": { attempts: -3, lockedUntil: Number.POSITIVE_INFINITY }
    })
    const state = await loadUnlockLockout()
    expect(state).toEqual({ attempts: 0, lockedUntil: 0 })
  })

  it("keeps a valid attempts counter alongside a garbage deadline", async () => {
    await chrome.storage.local.set({
      "paraloom.unlockLockout": { attempts: 3, lockedUntil: "soon" }
    })
    const state = await loadUnlockLockout()
    expect(state.attempts).toBe(3)
    expect(state.lockedUntil).toBe(0)
  })
})
