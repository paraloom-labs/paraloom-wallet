// spendV3 change durability (#1765): the change note must be booked BEFORE
// the transact is submitted, and a false-negative settlement confirmation must
// be reconciled against the on-chain tree before the inputs are left looking
// spendable. Previously the change note was written only inside `if (settled)`,
// so a transact that settled on-chain while `confirmSettled` timed out lost the
// change blinding outright, and the consumed inputs stayed `spent: false` with
// no resync — every re-spend then failed at ingress on an already-consumed
// nullifier.
//
// The prover is mocked because the wasm binary is a build input that is not in
// the repo, following tests/scan.test.ts: these tests pin the control flow —
// that the change note is persisted before submission, that it is persisted
// exactly once, and that the unsettled path re-derives the verdict from the
// tree — and not Poseidon itself.

import type { Connection } from "@solana/web3.js"
import { addNote, getNotes, type ShieldedNote } from "~lib/paraloom/notes"
import { spendV3 } from "~lib/paraloom/transactFlow"
import * as nacl from "tweetnacl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { installFakeChrome } from "./support/chromeStorage"

// Deterministic stand-ins for the circuit hashes, in `vi.hoisted` so they exist
// before the hoisted `vi.mock` factory runs. They depend on all of their
// inputs, so a note whose amount, blinding or key does not match its commitment
// is a mismatch here for the same reason it would be under Poseidon.
const { fakeCommitment, v3NoteCommitment, v3NoteCommitmentAsset, v3NotePubkey } =
  vi.hoisted(() => {
    const fakeCommitment = (amount: bigint, pubkeyHex: string, blindingHex: string) =>
      `c${amount.toString(16)}_${pubkeyHex.slice(0, 8)}_${blindingHex.slice(0, 8)}`
    return {
      fakeCommitment,
      v3NoteCommitment: vi.fn(async (a: bigint, p: string, b: string) =>
        fakeCommitment(a, p, b)
      ),
      v3NoteCommitmentAsset: vi.fn(async (a: bigint, p: string, b: string, s: string) =>
        `${fakeCommitment(a, p, b)}@${s.slice(0, 8)}`
      ),
      v3NotePubkey: vi.fn(async (privkeyHex: string) => `pub_${privkeyHex}`)
    }
  })

vi.mock("~lib/prover", () => ({
  v3NoteCommitment,
  v3NoteCommitmentAsset,
  v3NotePubkey,
  v3MerklePath: vi.fn(async () => ({
    path: ["00".repeat(32)],
    root: "ff".repeat(32)
  })),
  proveTransact: vi.fn(async () =>
    JSON.stringify({ nullifiers: [], output_commitments: [], proof: {} })
  ),
  NATIVE_ASSET_HEX: "00".repeat(32)
}))

const RECIPIENT_BOX_PUB = Buffer.from(nacl.box.keyPair().publicKey).toString("hex")

vi.mock("~lib/crypto/keyManagement", () => ({
  addressSpendPubHex: (addr: string) => `spend_${addr}`,
  addressBoxPubHex: () => RECIPIENT_BOX_PUB
}))

// The on-chain tree as the mocked `fetchV3Leaves` serves it. `treeMode`
// "allComputed" serves every commitment the mocked prover has produced so far
// (a settled transact's outputs are visible from the next fetch); "fixed"
// serves only the pre-seeded leaves plus, from `settleLandsOnCall`-th fetch
// onward, the settle commitment — the transact landing late, after the primary
// confirmation already gave up.
let treeMode: "fixed" | "allComputed" = "fixed"
let settleLandsOnCall = Infinity
let failOnCall: number | null = null
let extraLeaves: { commitmentHex: string }[] = []
let fetchCount = 0

function settleCommitmentHex(): string | undefined {
  const last = v3NoteCommitment.mock.calls.at(-1)
  return last ? fakeCommitment(last[0], last[1], last[2]) : undefined
}

vi.mock("~lib/paraloom/transact", () => ({
  fetchV3Leaves: vi.fn(async () => {
    fetchCount++
    if (failOnCall !== null && fetchCount === failOnCall) {
      throw new Error("rpc down")
    }
    const leaves = [...extraLeaves]
    if (treeMode === "allComputed") {
      for (const [a, p, b] of v3NoteCommitment.mock.calls) {
        leaves.push({ commitmentHex: fakeCommitment(a, p, b) })
      }
    } else if (fetchCount >= settleLandsOnCall) {
      const hex = settleCommitmentHex()
      if (hex) leaves.push({ commitmentHex: hex })
    }
    return leaves
  }),
  submitTransact: vi.fn(async () => ({ requestId: "req-test" })),
  sendDepositNote: vi.fn(async () => "sig-deposit")
}))

const ACCOUNT = "paraloom1" + "11".repeat(64)
const SPEND_PRIVKEY = "ab".repeat(32)
const OWN_PUB = `pub_${SPEND_PRIVKEY}`
const INPUT_BLIND = "11".repeat(32)
const INPUT_AMOUNT = 1000n
const PAY = 400n
const CHANGE = INPUT_AMOUNT - PAY // 600
const OWN_BOX_PUB = Buffer.from(nacl.box.keyPair().publicKey).toString("hex")
const CONNECTION = {} as unknown as Connection

function inputNote(): ShieldedNote {
  return {
    amount: INPUT_AMOUNT.toString(),
    blinding: INPUT_BLIND,
    assetId: "00".repeat(32),
    signature: "sig-in",
    createdAt: 1,
    spent: false,
    source: "deposit"
  }
}

function inputLeaf() {
  return { commitmentHex: fakeCommitment(INPUT_AMOUNT, OWN_PUB, INPUT_BLIND) }
}

async function spendWithdraw(confirmSettled: () => Promise<boolean>) {
  return spendV3(
    CONNECTION,
    ACCOUNT,
    SPEND_PRIVKEY,
    OWN_BOX_PUB,
    [inputNote()],
    PAY,
    { kind: "withdraw", recipientSolanaHex: "22".repeat(32) },
    { confirmSettled }
  )
}

async function changeNotes() {
  return (await getNotes(ACCOUNT)).filter((n) => n.source === "transfer")
}

beforeEach(() => {
  installFakeChrome()
  vi.clearAllMocks()
  treeMode = "fixed"
  settleLandsOnCall = Infinity
  failOnCall = null
  extraLeaves = [inputLeaf()]
  fetchCount = 0
})

describe("change note durability (#1765)", () => {
  it("books the change note before submission, even when settlement confirmation fails", async () => {
    await addNote(ACCOUNT, inputNote())

    // The transact never lands: the primary confirmation fails AND the final
    // tree recheck finds nothing. The bug was that this path stored no change
    // note at all, so the blinding was gone for good.
    const res = await spendWithdraw(async () => false)

    expect(res.settled).toBe(false)
    expect(res.changeLamports).toBe(CHANGE)
    const changes = await changeNotes()
    expect(changes).toHaveLength(1)
    expect(changes[0].amount).toBe(CHANGE.toString())
    expect(changes[0].blinding).toMatch(/^[0-9a-f]{64}$/)
    expect(changes[0].commitment).toBe(
      fakeCommitment(CHANGE, OWN_PUB, changes[0].blinding)
    )
    expect(changes[0].spent).toBe(false)
    expect(changes[0].leafIndex).toBeUndefined()
    expect(res.changeBlinding).toBe(changes[0].blinding)
    expect(res.changeCommitment).toBe(changes[0].commitment)
    // The inputs were NOT marked spent: the transact may genuinely have failed,
    // so the spend stays retryable (#792's half of the contract).
    const notes = await getNotes(ACCOUNT)
    expect(notes.find((n) => n.signature === "sig-in")!.spent).toBe(false)
  })

  it("marks the inputs spent when the final tree recheck finds the output commitment", async () => {
    await addNote(ACCOUNT, inputNote())

    // The primary confirmation fails (slow quorum / RPC lag), but the transact
    // DID land: the recheck — fetch #2, after the start-of-spend fetch — sees
    // the output commitment in the tree.
    settleLandsOnCall = 2
    const res = await spendWithdraw(async () => false)

    expect(res.settled).toBe(true)
    expect(res.changeLamports).toBe(CHANGE)
    const notes = await getNotes(ACCOUNT)
    expect(notes.find((n) => n.signature === "sig-in")!.spent).toBe(true)
    // The change note is still exactly one copy: the pre-submit persist plus
    // the settled path must not book it twice.
    expect(await changeNotes()).toHaveLength(1)
  })

  it("leaves the inputs unspent when the recheck rebuild itself fails", async () => {
    await addNote(ACCOUNT, inputNote())
    // The recheck is the second fetchV3Leaves call (the first rebuilds the tree
    // for the spend). A throw there is a transient RPC error, not a settlement
    // verdict — the same conservatism as dropPhantomNotes.
    failOnCall = 2

    const res = await spendWithdraw(async () => false)

    expect(res.settled).toBe(false)
    const notes = await getNotes(ACCOUNT)
    expect(notes.find((n) => n.signature === "sig-in")!.spent).toBe(false)
    expect(await changeNotes()).toHaveLength(1)
  })

  it("books the change note exactly once on the settled path", async () => {
    await addNote(ACCOUNT, inputNote())

    const res = await spendWithdraw(async () => true)

    expect(res.settled).toBe(true)
    const notes = await getNotes(ACCOUNT)
    expect(notes.find((n) => n.signature === "sig-in")!.spent).toBe(true)
    // Regression guard for the move: the settled branch used to addNote the
    // change itself, so persisting before submission as well would double-count
    // the balance.
    expect(await changeNotes()).toHaveLength(1)
  })

  it("books no change note when the spend has no change", async () => {
    await addNote(ACCOUNT, inputNote())

    const res = await spendV3(
      CONNECTION,
      ACCOUNT,
      SPEND_PRIVKEY,
      OWN_BOX_PUB,
      [inputNote()],
      INPUT_AMOUNT,
      { kind: "withdraw", recipientSolanaHex: "22".repeat(32) },
      { confirmSettled: async () => true }
    )

    expect(res.settled).toBe(true)
    expect(res.changeLamports).toBe(0n)
    expect(res.changeBlinding).toBe("")
    expect(res.changeCommitment).toBe("")
    expect(await changeNotes()).toHaveLength(0)
    const notes = await getNotes(ACCOUNT)
    expect(notes.find((n) => n.signature === "sig-in")!.spent).toBe(true)
  })
})

describe("transfer settlement via the tree (#1765)", () => {
  it("settles when the output commitment is in the tree", async () => {
    await addNote(ACCOUNT, inputNote())
    treeMode = "allComputed"

    const res = await spendV3(
      CONNECTION,
      ACCOUNT,
      SPEND_PRIVKEY,
      OWN_BOX_PUB,
      [inputNote()],
      PAY,
      { kind: "transfer", recipientShielded: "paraloom1" + "33".repeat(64) }
    )

    expect(res.settled).toBe(true)
    expect(res.changeLamports).toBe(CHANGE)
    const notes = await getNotes(ACCOUNT)
    expect(notes.find((n) => n.signature === "sig-in")!.spent).toBe(true)
    expect(await changeNotes()).toHaveLength(1)
  })

  it("recovers a transfer whose tree poll timed out, via the final recheck", async () => {
    vi.useFakeTimers()
    try {
      await addNote(ACCOUNT, inputNote())
      // The poll runs 150s at a 6s cadence: 26 fetches, plus the start-of-spend
      // fetch, so the recheck is fetch #28. The commitment appears only there —
      // the transact landed just after the poll gave up.
      settleLandsOnCall = 1 + 150_000 / 6_000 + 2

      const pending = spendV3(
        CONNECTION,
        ACCOUNT,
        SPEND_PRIVKEY,
        OWN_BOX_PUB,
        [inputNote()],
        PAY,
        { kind: "transfer", recipientShielded: "paraloom1" + "33".repeat(64) }
      )
      await vi.advanceTimersByTimeAsync(160_000)
      const res = await pending

      expect(res.settled).toBe(true)
      const notes = await getNotes(ACCOUNT)
      expect(notes.find((n) => n.signature === "sig-in")!.spent).toBe(true)
      expect(await changeNotes()).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
