import { createHash } from "node:crypto"

import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js"
import { describe, expect, it, vi } from "vitest"

// `bridge.ts` pulls in the prover module for NATIVE_ASSET_HEX, and the prover
// imports the Groth16 wasm plus `url:`-bundled proving keys, none of which Vite
// can load under a plain node test run. Neither is needed to inspect the
// instruction, so stub the module: everything under test is pure byte/account
// assembly.
vi.mock("~lib/prover", () => ({
  NATIVE_ASSET_HEX: "00".repeat(32),
  v3NotePubkey: () => new Uint8Array(32)
}))

import { buildDepositInstruction } from "~lib/paraloom/bridge"
import {
  BRIDGE_STATE_SEED,
  BRIDGE_VAULT_SEED,
  DEPOSIT_DISCRIMINATOR,
  DEPOSIT_NOTE_DISCRIMINATOR,
  MERKLE_TREE_SEED,
  PROGRAM_ID
} from "~lib/paraloom/constants"

const programId = new PublicKey(PROGRAM_ID)
const pda = (seed: string) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed)], programId)[0]

const anchorDiscriminator = (name: string) =>
  Array.from(createHash("sha256").update(name).digest().subarray(0, 8))

describe("buildDepositInstruction (native SOL deposit_note, #133)", () => {
  const depositor = Keypair.generate().publicKey
  const amount = 1_234_567n
  const recipient = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
  const randomness = Uint8Array.from({ length: 32 }, (_, i) => 101 + i)

  const ix = buildDepositInstruction(depositor, amount, recipient, randomness)

  it("targets the Paraloom bridge program", () => {
    expect(ix.programId.equals(programId)).toBe(true)
  })

  // The on-chain DepositNote struct requires 5 accounts in this exact order.
  // Dropping merkle_tree makes Anchor fail with AccountNotEnoughKeys (3003).
  it("passes all five DepositNote accounts in on-chain order", () => {
    expect(ix.keys).toHaveLength(5)
    expect(ix.keys[0].pubkey.equals(pda(BRIDGE_STATE_SEED))).toBe(true)
    expect(ix.keys[1].pubkey.equals(pda(BRIDGE_VAULT_SEED))).toBe(true)
    expect(ix.keys[2].pubkey.equals(pda(MERKLE_TREE_SEED))).toBe(true)
    expect(ix.keys[3].pubkey.equals(depositor)).toBe(true)
    expect(ix.keys[4].pubkey.equals(SystemProgram.programId)).toBe(true)
  })

  it("marks exactly the depositor as signer and writable", () => {
    expect(ix.keys.map((k) => k.isSigner)).toEqual([false, false, false, true, false])
    expect(ix.keys.map((k) => k.isWritable)).toEqual([true, true, true, true, false])
  })

  // Circuit v3 (#350) renamed deposit -> deposit_note. The selector must track
  // the on-chain handler, or Anchor answers InstructionFallbackNotFound (101).
  it("uses the deposit_note discriminator, not the legacy deposit one", () => {
    expect(Array.from(ix.data.subarray(0, 8))).toEqual(Array.from(DEPOSIT_NOTE_DISCRIMINATOR))
    expect(Array.from(ix.data.subarray(0, 8))).not.toEqual(Array.from(DEPOSIT_DISCRIMINATOR))
  })

  it("derives its discriminator from sha256(\"global:deposit_note\")", () => {
    expect(Array.from(DEPOSIT_NOTE_DISCRIMINATOR)).toEqual(anchorDiscriminator("global:deposit_note"))
  })

  it("keeps the argument layout: u64 amount LE | recipient | randomness", () => {
    expect(ix.data).toHaveLength(8 + 8 + 32 + 32)
    expect(new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength).getBigUint64(8, true)).toBe(amount)
    expect(Array.from(ix.data.subarray(16, 48))).toEqual(Array.from(recipient))
    expect(Array.from(ix.data.subarray(48, 80))).toEqual(Array.from(randomness))
  })
})
