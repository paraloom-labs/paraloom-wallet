// #128 — `transfer()` pulled both input Merkle paths in a loop and overwrote
// `root` with whichever response arrived last. The proof verifies against a
// single root, so a deposit or transact landing between the two HTTP reads
// produced a mixed-root proof the circuit rejects — submitted *after* the
// request was already queued.
//
// `transfer()` itself cannot run here (it ends in the wasm prover), so the
// extracted helper is exercised directly with its seams injected.

import { describe, expect, it } from "vitest"

import {
  fetchProofInputsMatchingRoot,
  type MerklePathResponse
} from "../lib/paraloom/transfer"
import type { ShieldedNote } from "../lib/paraloom/notes"

const NOTE_A: ShieldedNote = {
  amount: "100", blinding: "aa".repeat(32), assetId: "00".repeat(32),
  signature: "sig-a", spent: false, createdAt: 0
} as ShieldedNote
const NOTE_B: ShieldedNote = {
  amount: "200", blinding: "bb".repeat(32), assetId: "00".repeat(32),
  signature: "sig-b", spent: false, createdAt: 0
} as ShieldedNote

const INPUTS: [ShieldedNote, ShieldedNote] = [NOTE_A, NOTE_B]

const commitmentOf = async (_a: bigint, _p: string, blinding: string) =>
  blinding.padEnd(64, "0")

function paths(root: string, tag: string): (c: string) => Promise<MerklePathResponse> {
  return async () => ({ root, path: [`p-${tag}`], indices: [false] })
}

describe("#128 input paths must share one Merkle root", () => {
  it("accepts two paths from a stable tree", async () => {
    const { root, proofInputs } = await fetchProofInputsMatchingRoot(
      INPUTS, "pk", 3,
      { noteCommitment: commitmentOf, fetchPath: paths("root-1", "a") }
    )
    expect(root).toBe("root-1")
    expect(proofInputs).toHaveLength(2)
  })

  it("retries when the root moves between the two reads", async () => {
    // First attempt: root-1 then root-2 (a deposit landed in between).
    // Second attempt: both agree. The old code submitted the mixed pair.
    let call = 0
    const flapping = async (): Promise<MerklePathResponse> => {
      call++
      return call === 1
        ? { root: "root-1", path: ["p1"], indices: [false] }
        : { root: "root-2", path: ["p2"], indices: [false] }
    }
    const { root, proofInputs } = await fetchProofInputsMatchingRoot(
      INPUTS, "pk", 3, { noteCommitment: commitmentOf, fetchPath: flapping }
    )
    expect(root).toBe("root-2")
    expect(proofInputs).toHaveLength(2)
    expect(proofInputs.every((p) => p.path_hex[0] === "p2")).toBe(true)
  })

  it("throws rather than submitting a mixed-root proof", async () => {
    // A tree that never settles must fail loudly. Silent mixing is what the
    // bounty is about; an error costs the caller one retry, a bad proof costs
    // a queued request plus a wrong balance.
    let call = 0
    const alwaysMoving = async (): Promise<MerklePathResponse> => {
      call++
      return { root: `root-${call}`, path: [`p${call}`], indices: [false] }
    }
    await expect(
      fetchProofInputsMatchingRoot(
        INPUTS, "pk", 3, { noteCommitment: commitmentOf, fetchPath: alwaysMoving }
      )
    ).rejects.toThrow(/Merkle root moved/)
  })

  it("honours the attempt budget", async () => {
    let call = 0
    const counter = async (): Promise<MerklePathResponse> => {
      call++
      return { root: `r${call}`, path: [], indices: [] }
    }
    await expect(
      fetchProofInputsMatchingRoot(
        INPUTS, "pk", 2, { noteCommitment: commitmentOf, fetchPath: counter }
      )
    ).rejects.toThrow()
    // 2 notes per attempt × 2 attempts.
    expect(call).toBe(4)
  })
})
