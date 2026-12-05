import { describe, expect, it } from "vitest"

import {
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_RENT_PUBKEY,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  type Connection
} from "@solana/web3.js"

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID
} from "../lib/paraloom/constants"
import {
  assertSwapOutputLanded,
  assertSwapTxShape,
  associatedTokenAddress,
  minOutputAmount,
  validateSwapTransaction,
  type SwapTxValidationParams
} from "../lib/paraloom/swapTxValidation"

const TOKEN_PROGRAM = new PublicKey(TOKEN_PROGRAM_ID)
const ATA_PROGRAM = new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID)
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const WSOL_MINT = "So11111111111111111111111111111111111111112"

const FRESH = Keypair.generate()
const VAULT = Keypair.generate().publicKey
const INPUT_MINT = new PublicKey(USDC_MINT)
const OUTPUT_MINT = Keypair.generate().publicKey

function buildTx(instructions: TransactionInstruction[]): VersionedTransaction {
  const message = new TransactionMessage({
    payerKey: FRESH.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions
  }).compileToV0Message()
  return new VersionedTransaction(message)
}

function shapeParams(
  overrides: Partial<SwapTxValidationParams> = {}
): SwapTxValidationParams {
  return {
    fresh: FRESH.publicKey,
    inputMint: "SOL",
    inputLamports: 1_000_000_000n,
    outputMint: OUTPUT_MINT.toBase58(),
    expectedOutAmount: 1_000_000,
    slippageBps: 100,
    ...overrides
  }
}

function systemTransfer(from: PublicKey, to: PublicKey, lamports: number) {
  return SystemProgram.transfer({ fromPubkey: from, toPubkey: to, lamports })
}

function tokenTransfer(
  source: PublicKey,
  dest: PublicKey,
  authority: PublicKey,
  amount: bigint
) {
  const data = Buffer.alloc(9)
  data[0] = 3
  data.writeBigUInt64LE(amount, 1)
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false }
    ],
    data
  })
}

function tokenTransferChecked(
  source: PublicKey,
  mint: PublicKey,
  dest: PublicKey,
  authority: PublicKey,
  amount: bigint
) {
  const data = Buffer.alloc(10)
  data[0] = 12
  data.writeBigUInt64LE(amount, 1)
  data[9] = 6
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false }
    ],
    data
  })
}

function tokenClose(
  account: PublicKey,
  dest: PublicKey,
  authority: PublicKey
) {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: dest, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false }
    ],
    data: Buffer.from([9])
  })
}

function tokenApprove(
  source: PublicKey,
  delegate: PublicKey,
  owner: PublicKey,
  amount: bigint
) {
  const data = Buffer.alloc(9)
  data[0] = 4
  data.writeBigUInt64LE(amount, 1)
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: source, isSigner: false, isWritable: true },
      { pubkey: delegate, isSigner: false, isWritable: false },
      { pubkey: owner, isSigner: true, isWritable: false }
    ],
    data
  })
}

function ataCreate(owner: PublicKey, mint: PublicKey) {
  const ata = associatedTokenAddress(owner, mint)
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: FRESH.publicKey, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false }
    ],
    data: Buffer.from([0])
  })
}

describe("minOutputAmount", () => {
  it("discounts the quote by the slippage", () => {
    expect(minOutputAmount(1_000_000, 100)).toBe(990_000n)
    expect(minOutputAmount(1_000_000, 0)).toBe(1_000_000n)
    expect(minOutputAmount(1_000_000, 10_000)).toBe(0n)
  })

  it("rejects an invalid quote", () => {
    expect(() => minOutputAmount(-5, 100)).toThrow(/invalid out_amount/)
    expect(() => minOutputAmount(Number.NaN, 100)).toThrow(/invalid out_amount/)
  })
})

describe("assertSwapTxShape", () => {
  it("accepts a benign SOL-input swap: fee-payer-only signer, in-budget system transfer, output ATA create", () => {
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 1_000_000_000),
      ataCreate(FRESH.publicKey, OUTPUT_MINT)
    ])
    expect(() =>
      assertSwapTxShape(tx, tx.message.getAccountKeys(), shapeParams())
    ).not.toThrow()
  })

  it("rejects a transaction requiring a second signer", () => {
    const other = Keypair.generate()
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 100),
      SystemProgram.transfer({
        fromPubkey: other.publicKey,
        toPubkey: VAULT,
        lamports: 100
      })
    ])
    expect(() =>
      assertSwapTxShape(tx, tx.message.getAccountKeys(), shapeParams())
    ).toThrow(/exactly 1/)
  })

  it("rejects a system transfer above the approved input + rent allowance", () => {
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 1_000_000_000 + 6_000_000)
    ])
    expect(() =>
      assertSwapTxShape(tx, tx.message.getAccountKeys(), shapeParams())
    ).toThrow(/above the approved/)
  })

  it("rejects a token transfer from the input ATA above the approved amount", () => {
    const inputAta = associatedTokenAddress(FRESH.publicKey, INPUT_MINT)
    const dest = Keypair.generate().publicKey
    const tx = buildTx([
      tokenTransfer(inputAta, dest, FRESH.publicKey, 500_001n)
    ])
    expect(() =>
      assertSwapTxShape(
        tx,
        tx.message.getAccountKeys(),
        shapeParams({
          inputMint: USDC_MINT,
          inputLamports: 0n,
          inputToken: { mint: USDC_MINT, amount: 500_000n }
        })
      )
    ).toThrow(/above the approved/)
  })

  it("accepts a token transfer from the input ATA within the approved amount", () => {
    const inputAta = associatedTokenAddress(FRESH.publicKey, INPUT_MINT)
    const dest = Keypair.generate().publicKey
    const tx = buildTx([
      tokenTransfer(inputAta, dest, FRESH.publicKey, 500_000n)
    ])
    expect(() =>
      assertSwapTxShape(
        tx,
        tx.message.getAccountKeys(),
        shapeParams({
          inputMint: USDC_MINT,
          inputLamports: 0n,
          inputToken: { mint: USDC_MINT, amount: 500_000n }
        })
      )
    ).not.toThrow()
  })

  it("rejects a checked transfer of the wrong mint from the fresh address", () => {
    const inputAta = associatedTokenAddress(FRESH.publicKey, INPUT_MINT)
    const dest = Keypair.generate().publicKey
    const tx = buildTx([
      tokenTransferChecked(
        inputAta,
        OUTPUT_MINT,
        dest,
        FRESH.publicKey,
        100n
      )
    ])
    expect(() =>
      assertSwapTxShape(
        tx,
        tx.message.getAccountKeys(),
        shapeParams({
          inputMint: USDC_MINT,
          inputLamports: 0n,
          inputToken: { mint: USDC_MINT, amount: 500_000n }
        })
      )
    ).toThrow(/not the approved input mint/)
  })

  it("rejects a transfer debiting the output ATA", () => {
    const outputAta = associatedTokenAddress(FRESH.publicKey, OUTPUT_MINT)
    const dest = Keypair.generate().publicKey
    const tx = buildTx([
      tokenTransfer(outputAta, dest, FRESH.publicKey, 1n)
    ])
    expect(() =>
      assertSwapTxShape(tx, tx.message.getAccountKeys(), shapeParams())
    ).toThrow(/output ATA/)
  })

  it("rejects an approve granting a delegate over a fresh account", () => {
    const inputAta = associatedTokenAddress(FRESH.publicKey, INPUT_MINT)
    const delegate = Keypair.generate().publicKey
    const tx = buildTx([
      tokenApprove(inputAta, delegate, FRESH.publicKey, 500_000n)
    ])
    expect(() =>
      assertSwapTxShape(tx, tx.message.getAccountKeys(), shapeParams())
    ).toThrow(/authority grant/)
  })

  it("rejects closing a fresh-controlled token account to an attacker, but allows unwrapping wSOL to itself", () => {
    const attacker = Keypair.generate().publicKey
    const inputAta = associatedTokenAddress(FRESH.publicKey, INPUT_MINT)
    const drain = buildTx([
      tokenClose(inputAta, attacker, FRESH.publicKey)
    ])
    expect(() =>
      assertSwapTxShape(drain, drain.message.getAccountKeys(), shapeParams())
    ).toThrow(/drains a fresh-controlled account/)

    const wsolAta = associatedTokenAddress(
      FRESH.publicKey,
      new PublicKey(WSOL_MINT)
    )
    const unwrap = buildTx([
      tokenClose(wsolAta, FRESH.publicKey, FRESH.publicKey)
    ])
    expect(() =>
      assertSwapTxShape(
        unwrap,
        unwrap.message.getAccountKeys(),
        shapeParams({ outputMint: "SOL" })
      )
    ).not.toThrow()
  })

  it("rejects a fresh-paid ATA create for a mint that is not the output", () => {
    const wrongMint = Keypair.generate().publicKey
    const tx = buildTx([ataCreate(FRESH.publicKey, wrongMint)])
    expect(() =>
      assertSwapTxShape(tx, tx.message.getAccountKeys(), shapeParams())
    ).toThrow(/not the swap output/)
  })
})

// --- Simulation-layer tests (mocked Connection, no network) ---

function tokenAccountData(
  mint: PublicKey,
  owner: PublicKey,
  amount: bigint
): string {
  const buf = Buffer.alloc(165)
  mint.toBuffer().copy(buf, 0)
  owner.toBuffer().copy(buf, 32)
  buf.writeBigUInt64LE(amount, 64)
  return buf.toString("base64")
}

interface MockSimAccount {
  lamports: number
  data: [string, string]
}

function mockConnection(opts: {
  preSol: number
  preToken: { pubkey: PublicKey; mint: string; amount: string }[]
  simErr: unknown
  postSol: number
  postToken: Map<string, bigint>
}): Connection {
  return {
    getBalance: async () => opts.preSol,
    getParsedTokenAccountsByOwner: async () => ({
      value: opts.preToken.map((t) => ({
        pubkey: t.pubkey,
        account: {
          data: {
            parsed: {
              info: { mint: t.mint, tokenAmount: { amount: t.amount } }
            }
          }
        }
      }))
    }),
    simulateTransaction: async (_tx: unknown, config: unknown) => {
      const addresses = (
        config as { accounts: { addresses: string[] } }
      ).accounts.addresses
      const accounts: (MockSimAccount | null)[] = addresses.map((addr) => {
        if (addr === FRESH.publicKey.toBase58()) {
          return { lamports: opts.postSol, data: ["", "base64"] }
        }
        const amount = opts.postToken.get(addr)
        if (amount === undefined) return null
        const pre = opts.preToken.find((t) => t.pubkey.toBase58() === addr)
        return {
          lamports: 2_039_280,
          data: [
            tokenAccountData(
              new PublicKey(pre?.mint ?? USDC_MINT),
              FRESH.publicKey,
              amount
            ),
            "base64"
          ]
        }
      })
      return { value: { err: opts.simErr, accounts } }
    },
    getAddressLookupTable: async () => ({ value: null })
  } as unknown as Connection
}

describe("validateSwapTransaction (simulation)", () => {
  const inputAta = associatedTokenAddress(FRESH.publicKey, INPUT_MINT)
  const outputAta = associatedTokenAddress(FRESH.publicKey, OUTPUT_MINT)

  it("accepts a swap whose simulation lands the minimum output within budget", async () => {
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 1_000_000_000),
      ataCreate(FRESH.publicKey, OUTPUT_MINT)
    ])
    const conn = mockConnection({
      preSol: 1_010_000_000,
      preToken: [],
      simErr: null,
      postSol: 1_010_000_000 - 1_000_000_000 - 5_000,
      postToken: new Map([[outputAta.toBase58(), 990_000n]])
    })
    await expect(
      validateSwapTransaction(conn, tx, shapeParams())
    ).resolves.toBeUndefined()
  })

  it("rejects a swap whose simulated output is below the slippage-protected minimum", async () => {
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 1_000_000_000)
    ])
    const conn = mockConnection({
      preSol: 1_010_000_000,
      preToken: [],
      simErr: null,
      postSol: 1_010_000_000 - 1_000_000_000 - 5_000,
      postToken: new Map([[outputAta.toBase58(), 100n]])
    })
    await expect(validateSwapTransaction(conn, tx, shapeParams())).rejects.toThrow(
      /below the slippage-protected minimum/
    )
  })

  it("rejects a swap whose simulation drains extra SOL from the fresh address", async () => {
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 1_000_000_000)
    ])
    const conn = mockConnection({
      preSol: 1_060_000_000,
      preToken: [],
      simErr: null,
      postSol: 1_060_000_000 - 1_000_000_000 - 50_000_000,
      postToken: new Map([[outputAta.toBase58(), 990_000n]])
    })
    await expect(validateSwapTransaction(conn, tx, shapeParams())).rejects.toThrow(
      /below the .* minimum/
    )
  })

  it("rejects a swap whose simulation errors", async () => {
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 1_000_000_000)
    ])
    const conn = mockConnection({
      preSol: 1_010_000_000,
      preToken: [],
      simErr: "InstructionError",
      postSol: 0,
      postToken: new Map()
    })
    await expect(validateSwapTransaction(conn, tx, shapeParams())).rejects.toThrow(
      /failed simulation/
    )
  })

  it("rejects a swap that drains a non-input token account of the fresh address", async () => {
    const otherMint = Keypair.generate().publicKey
    const otherAta = associatedTokenAddress(FRESH.publicKey, otherMint)
    const tx = buildTx([
      systemTransfer(FRESH.publicKey, VAULT, 1_000_000_000)
    ])
    const conn = mockConnection({
      preSol: 1_010_000_000,
      preToken: [
        { pubkey: otherAta, mint: otherMint.toBase58(), amount: "7000" }
      ],
      simErr: null,
      postSol: 1_010_000_000 - 1_000_000_000 - 5_000,
      postToken: new Map([
        [outputAta.toBase58(), 990_000n],
        [otherAta.toBase58(), 0n]
      ])
    })
    await expect(validateSwapTransaction(conn, tx, shapeParams())).rejects.toThrow(
      /drains token account/
    )
  })
})

describe("assertSwapOutputLanded", () => {
  it("accepts the output ATA holding the minimum", async () => {
    const conn = {
      getTokenAccountBalance: async () => ({
        value: { amount: "990000" }
      })
    } as unknown as Connection
    await expect(
      assertSwapOutputLanded(
        conn,
        FRESH.publicKey,
        OUTPUT_MINT.toBase58(),
        990_000n
      )
    ).resolves.toBeUndefined()
  })

  it("rejects a short landing and a missing output account", async () => {
    const short = {
      getTokenAccountBalance: async () => ({ value: { amount: "100" } })
    } as unknown as Connection
    await expect(
      assertSwapOutputLanded(
        short,
        FRESH.publicKey,
        OUTPUT_MINT.toBase58(),
        990_000n
      )
    ).rejects.toThrow(/below the slippage-protected minimum/)

    const missing = {
      getTokenAccountBalance: async () => {
        throw new Error("could not find account")
      }
    } as unknown as Connection
    await expect(
      assertSwapOutputLanded(
        missing,
        FRESH.publicKey,
        OUTPUT_MINT.toBase58(),
        990_000n
      )
    ).rejects.toThrow(/never landed/)
  })

  it("checks a SOL output against the pre-swap baseline", async () => {
    // Detection threshold: a diversion is caught only when the diverted
    // minimum exceeds (allowance - actual fees), so the output here is sized
    // to be material (9,000,000 lamports) rather than dust.
    const conn = {
      getBalance: async () => 9_000_000 - 2_000_000 + 9_000_000
    } as unknown as Connection
    await expect(
      assertSwapOutputLanded(conn, FRESH.publicKey, "SOL", 9_000_000n, {
        balance: 9_000_000n,
        allowance: 10_000_000n
      })
    ).resolves.toBeUndefined()

    const diverted = {
      getBalance: async () => 9_000_000 - 2_000_000
    } as unknown as Connection
    await expect(
      assertSwapOutputLanded(diverted, FRESH.publicKey, "SOL", 9_000_000n, {
        balance: 9_000_000n,
        allowance: 10_000_000n
      })
    ).rejects.toThrow(/below the slippage-protected minimum/)
  })
})
