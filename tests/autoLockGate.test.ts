// #1769: `maybeAutoLock()` used to run only fire-and-forget — `void` at the
// top level and from the 1-minute alarm — and no `onMessage` handler awaited
// it. On a worker respawn triggered by an incoming message, a handler could
// win the race and `loadSession()` could succeed even though the idle time
// already exceeded the auto-lock threshold. The fix awaits the check at the
// top of the message dispatch, before any handler runs.
//
// These tests drive the real background listener (captured from
// `chrome.runtime.onMessage`) against the fake storage, with the session
// seeded unlocked and the last-activity timestamp aged past the threshold:
// the request must be answered from the post-lock state, never served.
//
// The prover is mocked the way scan.test.ts does it: the wasm binary is a
// build input that is not in the repo, and these tests pin the dispatch
// ordering, not the circuit.

import { isWalletLocked, type WalletStorage } from "~lib/storage/secure"
import { loadSession, saveSession, type WalletSession } from "~lib/storage/session"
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
const AUTO_LOCK_MINUTES = 30

type Listener = (
  message: any,
  sender: chrome.runtime.MessageSender,
  sendResponse: (response?: any) => void
) => boolean

let listener: Listener | null = null

/** Fake chrome with the storage areas plus the alarms/runtime surface the
 *  background module touches at import time. Storage is fresh per test (via
 *  installFakeChrome); the captured listener keeps working because the
 *  background code looks `chrome` up on the global at call time. */
function installFullFakeChrome(): void {
  const chrome = installFakeChrome() as unknown as Record<string, any>
  chrome.alarms = {
    create: () => {},
    onAlarm: { addListener: () => {} }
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
})

beforeEach(() => {
  installFullFakeChrome()
})

function makeSession(): WalletSession {
  return {
    wallet: {
      publicKey: new Uint8Array(32).fill(1),
      secretKey: new Uint8Array(64).fill(2),
      shieldedAddress: "paraloom1" + "11".repeat(32),
      boxPublicKey: new Uint8Array(32).fill(3),
      boxSecretKey: new Uint8Array(32).fill(4),
      spendPrivkey: new Uint8Array(32).fill(5)
    },
    accounts: [],
    currentAccountIndex: 0,
    seedPhrase: null
  }
}

async function seedUnlocked(opts: { ageMs?: number; swapPending?: boolean } = {}): Promise<void> {
  const chrome = (globalThis as unknown as { chrome: any }).chrome
  await chrome.storage.local.set({
    paraloom_wallet: {
      locked: false,
      autoLockMinutes: AUTO_LOCK_MINUTES
    } satisfies WalletStorage,
    paraloom_connections: [ORIGIN]
  })
  await saveSession(makeSession())
  // saveSession seeds the activity clock at unlock; age it by hand.
  await chrome.storage.session.set({
    paraloom_last_activity: Date.now() - (opts.ageMs ?? 0)
  })
  if (opts.swapPending) {
    await chrome.storage.session.set({
      swapJob: { status: "pending", startedAt: Date.now() }
    })
  }
}

/** Drive the captured listener like `chrome.runtime.sendMessage` would, and
 *  resolve with the response. Rejects instead of hanging if the listener
 *  never answers (e.g. a regression that drops the response). The resolve is
 *  deferred a microtask so `listenerReturned` is read after the listener
 *  itself has returned — a synchronous refusal answers before that. */
function send(
  type: string,
  sender: chrome.runtime.MessageSender = { origin: ORIGIN }
): Promise<{ listenerReturned: boolean | undefined; response: any }> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no response for ${type}`)), 2000)
    let listenerReturned: boolean | undefined
    listenerReturned = listener!({ type }, sender, (response: any) => {
      clearTimeout(timer)
      // Read listenerReturned on a microtask: it is assigned when the
      // listener call returns, which is after a synchronous sendResponse.
      void Promise.resolve().then(() => resolve({ listenerReturned, response }))
    })
  })
}

describe("#1769 auto-lock gate", () => {
  it("locks before serving a request past the threshold", async () => {
    await seedUnlocked({ ageMs: (AUTO_LOCK_MINUTES + 1) * 60 * 1000 })

    const { response } = await send("IS_CONNECTED")

    // Answered from the post-lock state: the session is gone, so the wallet
    // reports locked — before the fix this answered locked: false, serving
    // one more round of requests from an idle-past-threshold wallet.
    expect(response).toEqual({ connected: true, locked: true })
    expect(await loadSession()).toBeNull()
    expect(await isWalletLocked()).toBe(true)
    const sessionStore = await (
      globalThis as unknown as { chrome: any }
    ).chrome.storage.session.get("paraloom_session")
    expect(sessionStore.paraloom_session).toBeUndefined()
  })

  it("serves requests while still inside the threshold", async () => {
    await seedUnlocked({ ageMs: 60 * 1000 })

    const { response } = await send("IS_CONNECTED")

    expect(response).toEqual({ connected: true, locked: false })
    expect(await loadSession()).not.toBeNull()
    expect(await isWalletLocked()).toBe(false)
  })

  it("is a no-op when the wallet is already locked", async () => {
    const chrome = (globalThis as unknown as { chrome: any }).chrome
    await chrome.storage.local.set({
      paraloom_wallet: {
        locked: true,
        autoLockMinutes: AUTO_LOCK_MINUTES
      } satisfies WalletStorage,
      paraloom_connections: [ORIGIN]
    })

    const { response } = await send("IS_CONNECTED")
    expect(response).toEqual({ connected: true, locked: true })
    expect(await loadSession()).toBeNull()
  })

  it("holds the lock off while a swap is genuinely in flight", async () => {
    // The gate must not strand a swap: maybeAutoLock itself returns early
    // for a fresh pending swap job, and the gate must preserve that.
    await seedUnlocked({
      ageMs: (AUTO_LOCK_MINUTES + 1) * 60 * 1000,
      swapPending: true
    })

    const { response } = await send("IS_CONNECTED")

    expect(response).toEqual({ connected: true, locked: false })
    expect(await loadSession()).not.toBeNull()
    expect(await isWalletLocked()).toBe(false)
  })

  it("reports the post-lock state, not the stale unlocked state", async () => {
    await seedUnlocked({ ageMs: (AUTO_LOCK_MINUTES + 1) * 60 * 1000 })

    // GET_WALLET_STATE is popup-only, so it arrives from the extension page.
    const { response } = await send("GET_WALLET_STATE", {
      url: "chrome-extension://test/popup.html"
    })

    expect(response).toEqual({ locked: true })
  })

  it("does not serve a balance past the threshold", async () => {
    await seedUnlocked({ ageMs: (AUTO_LOCK_MINUTES + 1) * 60 * 1000 })

    const { response } = await send("GET_SHIELDED_BALANCE")

    // Session cleared by the gate, so the handler has nothing to read.
    expect(response).toEqual({ lamports: null })
  })

  it("answers an unknown message type instead of hanging the sender", async () => {
    await seedUnlocked()

    const { listenerReturned, response } = await send("DEFINITELY_NOT_A_REAL_TYPE")

    // Every branch now answers asynchronously after the gate, so the
    // listener returns true and the fallthrough must answer explicitly.
    expect(listenerReturned).toBe(true)
    expect(response).toEqual({ success: false, error: "unknown message type" })
  })

  it("still refuses popup-only messages from a page, synchronously", async () => {
    await seedUnlocked()

    const { listenerReturned, response } = await send("GET_PENDING_CONNECTION", {
      origin: ORIGIN
    })

    // The refusal touches no session state and stays ahead of the gate.
    expect(listenerReturned).toBe(false)
    expect(response).toEqual({ success: false, error: "not permitted" })
  })
})
