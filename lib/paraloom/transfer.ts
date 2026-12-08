// Shielded → shielded transfer (#197). Spends two notes the wallet owns and
// creates two outputs — one to the recipient, one change back to self — proving
// the TransferCircuit in the browser (#195) and encrypting each output to its
// recipient's shielded address (#196) so only they can discover and spend it.
// The spend secrets never leave the wallet.

import { addressBoxPubHex, addressSpendPubHex } from "~lib/crypto/keyManagement"
// The wasm prover is imported lazily at each call site: a module-scope import
// pulls the wasm binary in, which makes this file unloadable in a plain Node
// test runner (same reason as `keyManagement.ts`). `NATIVE_ASSET_HEX` is a
// constant, so it is inlined rather than imported.
const NATIVE_ASSET_HEX = "00".repeat(32)

import { PATH_SERVER_URL, TRANSFER_INGRESS_URL } from "./constants"
import { encryptNote } from "./noteCrypto"
import { confirmCommitmentInTree, type LeafRef } from "./settlementConfirm"
import {
  addDiscoveredNote,
  markNoteSpent,
  markNoteSpentByCommitment,
  type ShieldedNote
} from "./notes"

export interface MerklePathResponse {
  root: string
  path: string[]
  indices: boolean[]
}

export interface TransferResult {
  requestId: string
  changeCommitment: string
  /// True once the change output commitment is visible in the on-chain tree.
  /// Local bookkeeping is only mutated when this is true; a caller that cannot
  /// verify gets `false` and an untouched ledger rather than a silent mutation.
  settled: boolean
}

export interface TransferOptions {
  /// Settlement signal. Defaults to polling the Merkle tree for the change
  /// commitment, mirroring `transactFlow.confirmSettledByTree`.
  confirmSettled?: () => Promise<boolean>
  /// Seams for tests: the tree reader and the poll cadence.
  fetchLeaves?: () => Promise<LeafRef[]>
  settleTimeoutMs?: number
  settlePollMs?: number
}

const SETTLE_TIMEOUT_MS = 150_000
const SETTLE_POLL_MS = 2_000

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function randomHex32(): string {
  return toHex(crypto.getRandomValues(new Uint8Array(32)))
}

async function fetchPath(commitment: string): Promise<MerklePathResponse> {
  const res = await fetch(`${PATH_SERVER_URL}/merkle/path/${commitment}`)
  if (res.status === 404) {
    throw new Error("An input note is not indexed by the validators yet — try again shortly")
  }
  if (!res.ok) {
    throw new Error(`Path server error (${res.status})`)
  }
  return (await res.json()) as MerklePathResponse
}

// Send `amount` lamports from two owned input notes to `recipientShieldedAddress`,
// with the remainder as change back to this wallet. `inputs` must be exactly two
// unspent notes the wallet owns whose values sum to at least `amount` (the
// circuit is fixed 2-in/2-out and every input must be a real tree member).
export async function transfer(
  account: string,
  ownShieldedAddress: string,
  recipientShieldedAddress: string,
  amount: bigint,
  inputs: [ShieldedNote, ShieldedNote],
  spendPrivkeyHex: string,
  opts: TransferOptions = {}
): Promise<TransferResult> {
  const inputTotal = inputs.reduce((sum, n) => sum + BigInt(n.amount), 0n)
  if (inputTotal < amount) {
    throw new Error("Selected notes do not cover the transfer amount")
  }
  const change = inputTotal - amount

  // v2 (#293): an output binds the recipient's spend pubkey (so only they can
  // spend it) and is encrypted to their box pubkey (so only they can read it).
  const recipientSpendPub = addressSpendPubHex(recipientShieldedAddress)
  const recipientBoxPub = addressBoxPubHex(recipientShieldedAddress)
  const ownSpendPub = addressSpendPubHex(ownShieldedAddress)
  const ownBoxPub = addressBoxPubHex(ownShieldedAddress)

  const { root, proofInputs } = await fetchProofInputsMatchingRoot(
    inputs,
    spendPrivkeyHex
  )

  // Output 0 → recipient, output 1 → change back to self. Fresh blinding each.
  const outBlind0 = randomHex32()
  const outBlind1 = randomHex32()
  const outputs = [
    { amount: Number(amount), blinding_hex: outBlind0, pubkey_hex: recipientSpendPub },
    { amount: Number(change), blinding_hex: outBlind1, pubkey_hex: ownSpendPub }
  ]

  const { proveTransferV2 } = await import("~lib/prover")
  const { nullifiers, output_commitments, proof } = await proveTransferV2(
    root,
    NATIVE_ASSET_HEX,
    proofInputs,
    outputs
  )

  // Encrypt each output note to its recipient's box pubkey so they can discover
  // and spend it (they recompute the commitment with their own spend key).
  const ciphertexts = [
    encryptNote(recipientBoxPub, {
      amount,
      blindingHex: outBlind0,
      assetIdHex: NATIVE_ASSET_HEX
    }),
    encryptNote(ownBoxPub, { amount: change, blindingHex: outBlind1, assetIdHex: NATIVE_ASSET_HEX })
  ]

  const body = {
    nullifiers,
    output_commitments,
    // The node recomputes the authoritative post-state root from its own pool;
    // we send the current root (advisory). L2 verification uses the pool root.
    new_merkle_root: root,
    proof,
    ciphertexts
  }

  const res = await fetch(`${TRANSFER_INGRESS_URL}/transfer/submit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })
  if (!res.ok) {
    throw new Error(`Transfer ingress rejected the transfer (${res.status})`)
  }
  const { request_id } = (await res.json()) as { request_id: string }

  // The ingress returns a queue ticket, not a settlement: it accepts the request
  // before the proof is verified and the quorum settles it. Mutating the ledger
  // here marked both inputs spent and booked a change note whose commitment had
  // never landed. When settlement then failed the user saw real, still-spendable
  // notes disappear and a phantom change note accumulated that could never be
  // spent — corrupted in both directions with no way back. Wait for the change
  // commitment to appear in the tree first, exactly as `transactFlow` does
  // (paraloom-core#792).
  const changeCommitment = output_commitments[1]
  const settled = opts.confirmSettled
    ? await opts.confirmSettled()
    : await confirmCommitmentInTree(
        opts.fetchLeaves ?? (() => fetchLeavesForCommitment(changeCommitment)),
        changeCommitment,
        opts.settleTimeoutMs ?? SETTLE_TIMEOUT_MS,
        opts.settlePollMs ?? SETTLE_POLL_MS
      )

  if (!settled) {
    // Nothing is mutated. The caller keeps its inputs and retries or reports.
    return { requestId: request_id, changeCommitment, settled: false }
  }

  // Mark the spent inputs and store the change note locally (the recipient
  // discovers their output by scanning). A deposit note is identified by its
  // signature, a discovered transfer note by its commitment.
  for (const note of inputs) {
    if (note.signature) {
      await markNoteSpent(account, note.signature)
    }
    if (note.commitment) {
      await markNoteSpentByCommitment(account, note.commitment)
    }
  }
  await addDiscoveredNote(account, {
    amount: change.toString(),
    blinding: outBlind1,
    assetId: NATIVE_ASSET_HEX,
    signature: "",
    createdAt: Date.now(),
    spent: false,
    commitment: changeCommitment,
    source: "transfer"
  })

  return { requestId: request_id, changeCommitment, settled: true }
}

/// Fetch both Merkle paths and require them to prove against one root.
///
/// The proof verifies against a single `root`, so a pair drawn from two
/// different roots cannot both be valid. The previous loop overwrote `root` with
/// whichever response arrived last and submitted mixed-root paths: a deposit or
/// transact landing between the two HTTP calls produced a proof the circuit
/// rejects, after the request had already been queued. Retry while the tree
/// moves; a tree that never stabilises is an error, not something to paper over.
export async function fetchProofInputsMatchingRoot(
  inputs: [ShieldedNote, ShieldedNote],
  spendPrivkeyHex: string,
  maxAttempts = 3,
  /// Injectable seams. The wasm prover cannot load under a plain Node test
  /// runner, so the commitment computation and the path fetch are parameters
  /// rather than module-level calls.
  deps: {
    noteCommitment?: (
      amount: bigint,
      privkeyHex: string,
      blinding: string,
      assetId: string
    ) => Promise<string>
    fetchPath?: (commitment: string) => Promise<MerklePathResponse>
  } = {}
): Promise<{
  root: string
  proofInputs: Array<{
    amount: number
    blinding_hex: string
    privkey_hex: string
    path_hex: string[]
    indices: boolean[]
  }>
}> {
  const commitmentOf =
    deps.noteCommitment ??
    (async (amount: bigint, privkeyHex: string, blinding: string, assetId: string) => {
      const { noteCommitmentV2 } = await import("~lib/prover")
      return noteCommitmentV2(amount, privkeyHex, blinding, assetId)
    })
  const readPath = deps.fetchPath ?? fetchPath
  let lastRoots: string[] = []
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const proofInputs = []
    const roots: string[] = []
    for (const note of inputs) {
      const commitment = await commitmentOf(
        BigInt(note.amount),
        spendPrivkeyHex,
        note.blinding,
        note.assetId
      )
      const pathRes = await readPath(commitment)
      roots.push(pathRes.root)
      proofInputs.push({
        amount: Number(note.amount),
        blinding_hex: note.blinding,
        privkey_hex: spendPrivkeyHex,
        path_hex: pathRes.path,
        indices: pathRes.indices
      })
    }
    if (roots.every((r) => r === roots[0])) {
      return { root: roots[0], proofInputs }
    }
    lastRoots = roots
  }
  throw new Error(
    `Merkle root moved between input paths after ${maxAttempts} attempts; ` +
      `refusing to submit a mixed-root proof (${lastRoots.join(" vs ")})`
  )
}

/// Poll the tree for one commitment. Kept separate from `fetchPath` because the
/// settlement check wants the leaf list, not a single membership path.
async function fetchLeavesForCommitment(commitment: string): Promise<LeafRef[]> {
  const res = await fetch(`${PATH_SERVER_URL}/merkle/path/${commitment}`)
  if (res.status === 404) return []
  if (!res.ok) throw new Error(`Path server failed (${res.status})`)
  const body = (await res.json()) as { leaves?: LeafRef[] }
  return body.leaves ?? []
}
