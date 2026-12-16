import { describe, expect, it, vi } from "vitest"
import { Keypair, PublicKey, type Connection } from "@solana/web3.js"

vi.mock("~lib/crypto/keyManagement", () => ({
  addressSpendPubHex: vi.fn()
}))
vi.mock("~lib/prover", () => ({
  NATIVE_ASSET_HEX: "00".repeat(32)
}))

import { recoverReshieldedNote } from "~lib/paraloom/bridge"
import { DEPOSIT_NOTE_SPL_DISCRIMINATOR, PROGRAM_ID } from "~lib/paraloom/constants"

function buildDepositNoteSplData(amount: bigint, blindingByte: number): Uint8Array {
  const buf = new Uint8Array(80)
  buf.set(DEPOSIT_NOTE_SPL_DISCRIMINATOR, 0)
  const dv = new DataView(buf.buffer)
  dv.setBigUint64(8, amount, true)
  buf.fill(0x22, 16, 48) // pubkey
  buf.fill(blindingByte, 48, 80) // blinding
  return buf
}

describe("recoverReshieldedNote pagination (paraloom-core#1832)", () => {
  it("paginates past >12 dust transfers using `before` and recovers the landed deposit_note_spl", async () => {
    const freshPk = Keypair.generate().publicKey
    const depositSig = "sig-deposit-note-spl-landed"
    const swapSig = "sig-swap-anchor"
    const dustSigs = Array.from({ length: 25 }, (_, i) => `sig-dust-${i}`)
    // Newest-first ledger history: 25 dust transfers followed by the landed deposit
    const allSigs = [...dustSigs, depositSig].map((signature) => ({
      signature,
      err: null
    }))

    const pagesRequested: Array<{ limit?: number; before?: string; until?: string }> = []
    const getSignaturesForAddress = vi.fn(
      async (_pk: PublicKey, opts?: { limit?: number; before?: string; until?: string }) => {
        pagesRequested.push(opts ?? {})
        const start = opts?.before
          ? allSigs.findIndex((s) => s.signature === opts.before) + 1
          : 0
        const limit = opts?.limit ?? 100
        return allSigs.slice(start, start + limit)
      }
    )

    const depositData = buildDepositNoteSplData(9_876_543n, 0xab)
    const getTransaction = vi.fn(async (sig: string) => {
      if (sig === depositSig) {
        return {
          meta: { err: null },
          transaction: {
            message: {
              staticAccountKeys: [freshPk, new PublicKey(PROGRAM_ID)],
              compiledInstructions: [{ programIdIndex: 1, data: depositData }]
            }
          }
        }
      }
      // Dust transfer to system program
      return {
        meta: { err: null },
        transaction: {
          message: {
            staticAccountKeys: [freshPk, PublicKey.default],
            compiledInstructions: [{ programIdIndex: 1, data: new Uint8Array(12) }]
          }
        }
      }
    })

    const fakeConn = {
      getSignaturesForAddress,
      getTransaction
    } as unknown as Connection

    const recovered = await recoverReshieldedNote(fakeConn, freshPk.toBase58(), {
      untilSignature: swapSig,
      pageSize: 10
    })

    expect(recovered).toEqual({
      amount: "9876543",
      blindingHex: "ab".repeat(32),
      signature: depositSig
    })
    // Took 3 pages (0..9, 10..19, 20..25) and forwarded `until: swapSig` on every page
    expect(pagesRequested).toHaveLength(3)
    expect(pagesRequested[0]).toEqual({ limit: 10, until: swapSig })
    expect(pagesRequested[1]).toEqual({ limit: 10, before: dustSigs[9], until: swapSig })
    expect(pagesRequested[2]).toEqual({ limit: 10, before: dustSigs[19], until: swapSig })
  })

  it("skips failed signatures without issuing getTransaction RPC calls", async () => {
    const freshPk = Keypair.generate().publicKey
    const getSignaturesForAddress = vi.fn(async () => [
      { signature: "sig-failed-dust", err: { InstructionError: [0, "Custom"] } }
    ])
    const getTransaction = vi.fn()

    const fakeConn = {
      getSignaturesForAddress,
      getTransaction
    } as unknown as Connection

    const result = await recoverReshieldedNote(fakeConn, freshPk.toBase58())
    expect(result).toBeNull()
    expect(getTransaction).not.toHaveBeenCalled()
  })
})
