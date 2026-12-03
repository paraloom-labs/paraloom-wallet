// #1768: a silent reconnect by an already-approved origin must not refresh
// the auto-lock timer. `handleConnect` used to call `recordActivity()` on
// every successful connect, so an approved origin polling `connect()` faster
// than the auto-lock interval kept `last` fresh forever and the wallet never
// re-locked while the tab stayed open.
//
// These tests drive the real background listener (captured from
// `chrome.runtime.onMessage`) against the fake storage: a silent reconnect
// must leave `paraloom_last_activity` exactly where it was, while the two
// paths that follow a genuine user gesture — unlocking in the popup, and
// approving a first-time connection in the popup — must still refresh it.
// The alarm listener is captured too, so the end-to-end claim is pinned:
// after silent reconnects past the threshold, the 1-minute auto-lock alarm
// still fires and locks the wallet.
//
// The prover is mocked the way scan.test.ts does it: the wasm binary is a
// build input that is not in the repo, and these tests pin the activity
// bookkeeping, not the circuit.

import { isOriginApproved } from "~lib/storage/connections"
import { isWalletLocked, type WalletStorage } from "~lib/storage/secure"
import { getLastActivity, loadSession, saveSession, type WalletSession } from "~lib/storage/session"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { installFakeChrome } from "./support/chromeStorage"

vi.mock("~lib/prover", () => ({
  v3NoteCommitment: vi.fn(async () => "commitment"),
  v3NoteCommitmentAsset: vi.fn(async () => "commitment"),
  v3NotePubkey: vi.fn(async (privkeyHex: string) => `pub_${privkeyHex}`),
  assetIdForMint: vi.fn(async () => "00".repeat(32)),
  proveTransact: vi.fn(async () => ({})),
  v3MerklePath: vi.fn(async () => []),
  NATIVE_ASSET_HEX: "00".repeat(32)
}))

const ORIGIN = "https://app.paraloom.io"
const ADDRESS = "paraloom1" + "22".repeat(32)
const AUTO_LOCK_MINUTES = 30

type Listener = (
  message: any,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void
) => boolean

let listener: Listener | null = null
let alarmListener: ((alarm: { name: string }) => void) | null = null

/** Fake chrome with the storage areas plus the alarms/runtime surface the
 *  background module touches at import time. Storage is fresh per test (via
 *  installFakeChrome); the captured listeners keep working because the
 *  background code looks `chrome` up on the global at call time. */
function installFullFakeChrome(): void {
  const chrome = installFakeChrome() as unknown as Record<string, any>
  chrome.alarms = {
    create: () => {},
    onAlarm: {
      addListener: (fn: (alarm: { name: string }) => void) => {
        alarmListener = fn
      }
    }
  }
  chrome.runtime = {
    onMessage: {
      addListener: (fn: Listener) => {
        listener = fn
      }
    },
    getURL: (path: string) => `chrome-extension://test/${path}`,
    getPlatformInfo: async () => ({})
  }
}

beforeAll(async () => {
  installFullFakeChrome()
  // Dynamic import: the background module registers its listeners and runs
  // `void maybeAutoLock()` at import time, so the fake chrome must exist
  // first. Imported once; per-test state lives in the fake storage, which
  // beforeEach replaces.
  await import("~src/background/index")
  expect(listener).not.toBeNull()
  expect(alarmListener).not.toBeNull()
})

beforeEach(() => {
  installFullFakeChrome()
})

function fakeChrome(): any {
  return (globalThis as unknown as { chrome: any }).chrome
}

function makeSession(): WalletSession {
  return {
    wallet: {
      publicKey: new Uint8Array(32).fill(1),
      secretKey: new Uint8Array(64).fill(2),
      shieldedAddress: ADDRESS,
      boxPublicKey: new Uint8Array(32).fill(3),
      boxSecretKey: new Uint8Array(32).fill(4),
      spendPrivkey: new Uint8Array(32).fill(5)
    },
    accounts: [],
    currentAccountIndex: 0,
    seedPhrase: null
  }
}

/** Seed a stored wallet (what `handleConnect` reads for the address) plus an
 *  approved origin, unlocked, with the activity clock aged by `ageMs`. */
async function seedUnlockedApproved(opts: { ageMs?: number } = {}): Promise<number> {
  await fakeChrome().storage.local.set({
    paraloom_wallet: {
      wallet: {
        address: ADDRESS,
        encryptedData: {},
        createdAt: 0
      },
      locked: false,
      autoLockMinutes: AUTO_LOCK_MINUTES
    } as unknown as WalletStorage,
    paraloom_connections: [ORIGIN]
  })
  await saveSession(makeSession())
  // saveSession seeds the activity clock at unlock; age it by hand.
  const aged = Date.now() - (opts.ageMs ?? 0)
  await fakeChrome().storage.session.set({ paraloom_last_activity: aged })
  return aged
}

/** Drive the captured listener like `chrome.runtime.sendMessage` would, and
 *  resolve with the response. Rejects instead of hanging if the listener
 *  never answers (e.g. a regression that drops the response). The resolve is
 *  deferred a microtask so `listenerReturned` is read after the listener
 *  itself has returned — a synchronous refusal answers before that. */
function sendMsg(
  message: any,
  sender: chrome.runtime.MessageSender = { origin: ORIGIN }
): Promise<{ listenerReturned: boolean | undefined; response: any }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no response for ${message.type}`)), 2000)
    let listenerReturned: boolean | undefined
    listenerReturned = listener!(message, sender, (response: any) => {
      clearTimeout(timer)
      // Read listenerReturned on a microtask: it is assigned when the
      // listener call returns, which is after a synchronous sendResponse.
      void Promise.resolve().then(() => resolve({ listenerReturned, response }))
    })
  })
}

const POPUP_SENDER: chrome.runtime.MessageSender = {
  url: "chrome-extension://test/popup.html"
}

describe("#1768 silent reconnect must not refresh the auto-lock timer", () => {
  it("silent reconnect succeeds but leaves last-activity untouched", async () => {
    const aged = await seedUnlockedApproved({ ageMs: 25 * 60 * 1000 })

    const { response } = await sendMsg({ type: "CONNECT_WALLET" })

    expect(response).toEqual({
      success: true,
      data: { address: ADDRESS, publicKey: ADDRESS }
    })
    // The connect went through, but the idle clock did not move: before the
    // fix this read back ~Date.now(), letting a polling origin hold the
    // wallet unlocked forever.
    expect(await getLastActivity()).toBe(aged)
    expect(await loadSession()).not.toBeNull()
  })

  it("repeated silent reconnects cannot hold the session open past the threshold", async () => {
    const aged = await seedUnlockedApproved({
      ageMs: (AUTO_LOCK_MINUTES + 1) * 60 * 1000
    })

    // An approved origin polling connect() every minute, exactly the
    // reproduction in the issue.
    for (let i = 0; i < 3; i++) {
      const { response } = await sendMsg({ type: "CONNECT_WALLET" })
      expect(response.success).toBe(true)
    }
    expect(await getLastActivity()).toBe(aged)

    // The 1-minute auto-lock alarm still fires on the stale timestamp and
    // locks: the session is cleared and the wallet reports locked.
    alarmListener!({ name: "paraloom-auto-lock" })
    await new Promise((r) => setTimeout(r, 50))
    expect(await loadSession()).toBeNull()
    expect(await isWalletLocked()).toBe(true)
  })

  it("a connect after an explicit unlock still refreshes activity", async () => {
    const aged = Date.now() - 25 * 60 * 1000
    await fakeChrome().storage.local.set({
      paraloom_wallet: {
        wallet: { address: ADDRESS, encryptedData: {}, createdAt: 0 },
        locked: true,
        autoLockMinutes: AUTO_LOCK_MINUTES
      } as unknown as WalletStorage,
      paraloom_connections: [ORIGIN]
    })
    await fakeChrome().storage.session.set({ paraloom_last_activity: aged })

    // The user unlocks in the popup shortly after the page asks to connect.
    const pending = sendMsg({ type: "CONNECT_WALLET" })
    setTimeout(() => {
      void (async () => {
        const store = await fakeChrome().storage.local.get("paraloom_wallet")
        await fakeChrome().storage.local.set({
          paraloom_wallet: { ...store.paraloom_wallet, locked: false }
        })
      })()
    }, 100)
    const { response } = await pending

    expect(response).toEqual({
      success: true,
      data: { address: ADDRESS, publicKey: ADDRESS }
    })
    const last = await getLastActivity()
    expect(last).not.toBeNull()
    expect(last!).toBeGreaterThan(aged)
    expect(Date.now() - last!).toBeLessThan(10_000)
  })

  it("a first-time approval in the popup still refreshes activity", async () => {
    const aged = await seedUnlockedApproved({ ageMs: 25 * 60 * 1000 })
    // Un-approve the origin: this connect must go through the popup.
    await fakeChrome().storage.local.set({ paraloom_connections: [] })

    const pending = sendMsg({ type: "CONNECT_WALLET" })
    // The connect handler registers the pending approval asynchronously
    // (after its storage reads), so poll until the popup can see it.
    let pendingConn: any = null
    for (let i = 0; i < 20 && !pendingConn; i++) {
      const r = await sendMsg({ type: "GET_PENDING_CONNECTION" }, POPUP_SENDER)
      pendingConn = r.response
      if (!pendingConn) await new Promise((r) => setTimeout(r, 50))
    }
    expect(pendingConn).toEqual({ id: expect.any(Number), origin: ORIGIN })
    const { response: approved } = await sendMsg(
      { type: "APPROVE_CONNECTION", id: pendingConn.id },
      POPUP_SENDER
    )
    expect(approved).toEqual({ success: true })
    const { response } = await pending

    expect(response).toEqual({
      success: true,
      data: { address: ADDRESS, publicKey: ADDRESS }
    })
    expect(await isOriginApproved(ORIGIN)).toBe(true)
    const last = await getLastActivity()
    expect(last).not.toBeNull()
    expect(last!).toBeGreaterThan(aged)
    expect(Date.now() - last!).toBeLessThan(10_000)
  })
})
