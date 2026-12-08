import { beforeEach, describe, expect, it } from "vitest"
import {
  consumePendingConnection,
  getValidPendingConnection,
  PENDING_CONN_KEY,
  savePendingConnection
} from "~lib/storage/pendingConnection"
import { installFakeChrome, type FakeChrome } from "./support/chromeStorage"

let chrome: FakeChrome

beforeEach(() => {
  chrome = installFakeChrome()
})

describe("pendingConnection expiry & approval validation (#305)", () => {
  it("persists expiresAt and returns the pending request while still fresh", async () => {
    const t0 = 1_700_000_000_000
    await savePendingConnection(7, "https://app.paraloom.io", 120_000, t0)

    const valid = await getValidPendingConnection(t0 + 60_000)
    expect(valid).toEqual({
      id: 7,
      origin: "https://app.paraloom.io",
      expiresAt: t0 + 120_000
    })
  })

  it("evicts and returns null for an expired pending request after service-worker eviction", async () => {
    const t0 = 1_700_000_000_000
    await savePendingConnection(7, "https://app.paraloom.io", 120_000, t0)

    const stale = await getValidPendingConnection(t0 + 120_000)
    expect(stale).toBeNull()
    expect(chrome.storage.session.raw[PENDING_CONN_KEY]).toBeUndefined()
  })

  it("treats legacy pendingConn records without expiresAt as expired and clears them", async () => {
    await chrome.storage.session.set({
      [PENDING_CONN_KEY]: { id: 3, origin: "https://legacy.example" }
    })

    expect(await getValidPendingConnection()).toBeNull()
    expect(chrome.storage.session.raw[PENDING_CONN_KEY]).toBeUndefined()
  })

  it("fails closed on consumePendingConnection when missing, expired, or id-mismatched", async () => {
    // Missing
    expect(await consumePendingConnection(1)).toEqual({ ok: false, reason: "missing" })

    // Mismatched id (does not clear the valid pending request for another id)
    const t0 = 1_700_000_000_000
    await savePendingConnection(10, "https://app.paraloom.io", 120_000, t0)
    expect(await consumePendingConnection(99, t0 + 1_000)).toEqual({
      ok: false,
      reason: "mismatch"
    })
    expect(await getValidPendingConnection(t0 + 1_000)).not.toBeNull()

    // Expired
    expect(await consumePendingConnection(10, t0 + 120_001)).toEqual({
      ok: false,
      reason: "expired"
    })
    expect(chrome.storage.session.raw[PENDING_CONN_KEY]).toBeUndefined()
  })

  it("consumes and clears a valid matching pending connection once", async () => {
    const t0 = 1_700_000_000_000
    await savePendingConnection(42, "https://app.paraloom.io", 120_000, t0)

    const first = await consumePendingConnection(42, t0 + 5_000)
    expect(first).toEqual({
      ok: true,
      record: {
        id: 42,
        origin: "https://app.paraloom.io",
        expiresAt: t0 + 120_000
      }
    })
    // Second attempt with same id must fail closed
    expect(await consumePendingConnection(42, t0 + 5_001)).toEqual({
      ok: false,
      reason: "missing"
    })
  })
})
