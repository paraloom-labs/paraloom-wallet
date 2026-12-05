// Router-transaction validation for private swaps (#1784).
//
// The routing service builds the swap transaction and the wallet signs it with
// the fresh key — until now with zero client-side validation between
// `VersionedTransaction.deserialize` and `tx.sign([fresh])`. A malicious or
// compromised router could choose the exact bytes the fresh key signs: drain
// the fresh address, swap to a different mint, or report a falsified
// `out_amount`. This module closes that gap in two layers, both run BEFORE
// signing:
//
//  1. Static shape checks (`assertSwapTxShape`, no RPC): the fresh key must be
//     the sole required signer and the fee payer, and no top-level instruction
//     may move funds out of a fresh-controlled account beyond the approved
//     input (plus a small rent allowance for ATA creation). The Jupiter swap
//     instruction itself is opaque at this layer — its amounts live inside
//     CPIs — so the static pass also caps direct-drain vectors (system/token
//     transfers, closes, approvals, authority grants) rather than pretending
//     to audit the aggregator.
//  2. Simulation (`validateSwapTransaction`, RPC): the unsigned transaction is
//     simulated with `sigVerify: false` and the post-simulation balances are
//     checked — fresh SOL may not fall below (pre - approved input - fee/rent
//     allowance + slippage-protected minimum output), every fresh token
//     account may not fall except the approved input, and the output ATA must
//     hold at least the slippage-protected minimum. A simulation error, or a
//     balance outside those bounds, fails closed: the swap aborts before
//     signing and the funds stay at the fresh address for the resume path.
//
// `assertSwapOutputLanded` is the post-confirmation second layer: after the
// swap confirms, the ACTUAL landed balance is read on-chain and must clear
// the same slippage-protected minimum before the swap is recorded as settled
// — so a falsified router `out_amount` can never be persisted as the result.
//
// Fail-closed by design: every check throws on uncertainty (unresolvable
// lookup table, missing simulation accounts, unparseable balances). A false
// rejection strands nothing — the withdrawn funds sit at the fresh address
// and `resumeSwapAtFreshAddress` retries the leg.

import {
  PublicKey,
  SystemProgram,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Connection,
  type MessageAccountKeys,
  type VersionedMessage
} from "@solana/web3.js"

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID
} from "./constants"
import { isNativeSolOutput, WSOL_MINT } from "./swapReconcileClassify"

/** SOL the simulation may consume beyond the approved swap input: tx +
 *  priority fees plus ATA rents. A legit Jupiter tx spends far less; anything
 *  beyond this is a drain, not a fee. */
export const SWAP_FEE_ALLOWANCE_LAMPORTS = 10_000_000n
/** SOL a top-level instruction may move out of the fresh address beyond the
 *  approved SOL input: two ATA rents (~0.00204 each) with margin. */
export const ATA_RENT_ALLOWANCE_LAMPORTS = 5_000_000n
/** How many fresh-paid ATA creates one router transaction may contain: the
 *  wrapped-SOL account and the output-token account, nothing more. */
const MAX_ROUTER_ATA_CREATES = 2

const TOKEN_PROGRAM = new PublicKey(TOKEN_PROGRAM_ID)
const ATA_PROGRAM = new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID)
const SYSTEM_PROGRAM = SystemProgram.programId
const WSOL = new PublicKey(WSOL_MINT)

// SPL Token program instruction discriminators (single leading byte).
const TOKEN_TRANSFER = 3
const TOKEN_APPROVE = 4
const TOKEN_REVOKE = 5
const TOKEN_SET_AUTHORITY = 6
const TOKEN_MINT_TO = 7
const TOKEN_BURN = 8
const TOKEN_CLOSE_ACCOUNT = 9
const TOKEN_FREEZE_ACCOUNT = 10
const TOKEN_THAW_ACCOUNT = 11
const TOKEN_TRANSFER_CHECKED = 12

// System program instruction discriminators (u32 LE).
const SYSTEM_CREATE_ACCOUNT = 0
const SYSTEM_TRANSFER = 2
const SYSTEM_CREATE_ACCOUNT_WITH_SEED = 3
const SYSTEM_ALLOCATE_WITH_SEED = 9
const SYSTEM_ASSIGN_WITH_SEED = 10
const SYSTEM_TRANSFER_WITH_SEED = 11

// Associated Token program instruction discriminators (single leading byte).
const ATA_CREATE = 0
const ATA_CREATE_IDEMPOTENT = 1

export interface SwapTxValidationParams {
  /** Ephemeral keypair's public key: the only signer the tx may require. */
  fresh: PublicKey
  /** "SOL" or SPL mint base58 of the swap input. */
  inputMint: string
  /** Lamports of SOL input (0 when the input is a token). */
  inputLamports: bigint
  /** Token input leg, when the input is an SPL mint. */
  inputToken?: { mint: string; amount: bigint }
  /** "SOL" / WSOL mint or SPL mint base58 of the swap output. */
  outputMint: string
  /** Router-quoted output, in the output's base units (lamports for SOL). */
  expectedOutAmount: number
  /** Max slippage in bps (default 100 = 1%). */
  slippageBps?: number
}

/** Slippage-protected minimum output: the router quote discounted by the
 *  approved slippage. The quote itself may already be slippage-adjusted, in
 *  which case this is a looser bound — it still catches total diversion (0
 *  landed) and any large skim, which is what the check is for. */
export function minOutputAmount(
  expectedOutAmount: number,
  slippageBps = 100
): bigint {
  if (!Number.isFinite(expectedOutAmount) || expectedOutAmount < 0) {
    throw new Error("router quoted an invalid out_amount")
  }
  const bps = Math.max(0, Math.min(10_000, Math.floor(slippageBps)))
  return (
    (BigInt(Math.floor(expectedOutAmount)) * BigInt(10_000 - bps)) /
    10_000n
  )
}

/** The associated token account of `owner` for `mint` (vendored from
 *  bridge.ts so this module stays free of prover/wasm imports). */
export function associatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), TOKEN_PROGRAM.toBytes(), mint.toBytes()],
    ATA_PROGRAM
  )[0]
}

function fail(message: string): never {
  throw new Error(`swap transaction failed validation: ${message}`)
}

function readU32LE(data: Uint8Array, offset: number): number {
  return (
    data[offset] |
    (data[offset + 1] << 8) |
    (data[offset + 2] << 16) |
    (data[offset + 3] << 24)
  )
}

function readU64LE(data: Uint8Array, offset: number): bigint {
  let v = 0n
  for (let i = 0; i < 8; i++) {
    v |= BigInt(data[offset + i]) << BigInt(8 * i)
  }
  return v
}

/** Resolve every account index in a versioned message to its pubkey. Static
 *  keys resolve directly; v0 lookup-table entries are loaded from the RPC
 *  (failing closed when a table cannot be loaded). */
export async function resolveAccountKeys(
  connection: Connection,
  message: VersionedMessage
): Promise<MessageAccountKeys> {
  if (message.version !== 0) return message.getAccountKeys()
  const lookups = message.addressTableLookups
  if (lookups.length === 0) return message.getAccountKeys()
  const tables: AddressLookupTableAccount[] = []
  for (const lookup of lookups) {
    const { value } = await connection.getAddressLookupTable(lookup.accountKey)
    if (!value) {
      fail(
        `references address lookup table ${lookup.accountKey.toBase58()} that could not be loaded`
      )
    }
    tables.push(value)
  }
  return message.getAccountKeys({
    addressLookupTableAccounts: tables
  })
}

/**
 * Static checks over a router-built swap transaction. Pure except for the
 * already-resolved `accountKeys` (see `resolveAccountKeys`): no RPC, no
 * signing. Throws on the first violation.
 *
 * Checked:
 *  - the fresh key is the sole required signer and the fee payer;
 *  - no top-level system transfer / account creation moves SOL out of the
 *    fresh address beyond the approved input + ATA rent allowance;
 *  - no top-level token transfer moves tokens out of a fresh-controlled ATA
 *    beyond the approved input (the output ATA may never be debited at all);
 *  - no close / approve / burn / authority-grant instruction touches a
 *    fresh-controlled account (except unwrapping wSOL back to the fresh
 *    address, the standard SOL-output path);
 *  - fresh-paid ATA creates are bounded and only for the output mint or
 *    wrapped SOL, owned by the fresh address.
 *
 * Deliberately NOT checked here: the amounts inside the aggregator's swap
 * instruction (opaque CPIs) — those are verified by the simulation layer.
 */
export function assertSwapTxShape(
  tx: VersionedTransaction,
  accountKeys: MessageAccountKeys,
  params: SwapTxValidationParams
): void {
  const { fresh, inputLamports } = params
  const message = tx.message

  if (message.header.numRequiredSignatures !== 1) {
    fail(
      `requires ${message.header.numRequiredSignatures} signers, expected exactly 1 (the fresh key)`
    )
  }
  if (!accountKeys.get(0)?.equals(fresh)) {
    fail("fee payer is not the fresh address")
  }

  const inputAta =
    params.inputToken != null
      ? associatedTokenAddress(fresh, new PublicKey(params.inputToken.mint))
      : null
  const outputAta =
    !isNativeSolOutput(params.outputMint) && params.outputMint !== "SOL"
      ? associatedTokenAddress(fresh, new PublicKey(params.outputMint))
      : null
  const wsolAta = associatedTokenAddress(fresh, WSOL)

  const keyAt = (indexes: number[], i: number): PublicKey | undefined =>
    accountKeys.get(indexes[i])

  let ataCreates = 0
  for (const ix of message.compiledInstructions) {
    const programId = accountKeys.get(ix.programIdIndex)
    if (!programId) fail("instruction references an unknown program id")
    const data = ix.data

    if (programId.equals(SYSTEM_PROGRAM)) {
      if (data.length < 4) continue
      const kind = readU32LE(data, 0)
      if (kind === SYSTEM_TRANSFER) {
        if (data.length < 12) fail("malformed system transfer instruction")
        const from = keyAt(ix.accountKeyIndexes, 0)
        const lamports = readU64LE(data, 4)
        if (
          from?.equals(fresh) &&
          lamports > inputLamports + ATA_RENT_ALLOWANCE_LAMPORTS
        ) {
          fail(
            `system transfer moves ${lamports} lamports out of the fresh address, above the approved ${inputLamports} + rent allowance`
          )
        }
      } else if (kind === SYSTEM_CREATE_ACCOUNT) {
        if (data.length < 12) fail("malformed system create-account instruction")
        const payer = keyAt(ix.accountKeyIndexes, 0)
        const lamports = readU64LE(data, 4)
        if (payer?.equals(fresh) && lamports > ATA_RENT_ALLOWANCE_LAMPORTS) {
          fail(
            `system create-account funds ${lamports} lamports from the fresh address, above the rent allowance`
          )
        }
      } else if (
        kind === SYSTEM_CREATE_ACCOUNT_WITH_SEED ||
        kind === SYSTEM_ALLOCATE_WITH_SEED ||
        kind === SYSTEM_ASSIGN_WITH_SEED ||
        kind === SYSTEM_TRANSFER_WITH_SEED
      ) {
        const from = keyAt(ix.accountKeyIndexes, 0)
        if (from?.equals(fresh)) {
          fail("seed-addressed system instruction moves funds from the fresh address")
        }
      }
      continue
    }

    if (programId.equals(TOKEN_PROGRAM)) {
      if (data.length < 1) continue
      const kind = data[0]
      const involvesFresh = ix.accountKeyIndexes.some((idx) =>
        accountKeys.get(idx)?.equals(fresh)
      )
      if (
        kind === TOKEN_TRANSFER ||
        kind === TOKEN_TRANSFER_CHECKED
      ) {
        const checked = kind === TOKEN_TRANSFER_CHECKED
        const amountOffset = 1
        if (data.length < amountOffset + 8) {
          fail("malformed token transfer instruction")
        }
        const amount = readU64LE(data, amountOffset)
        const source = keyAt(ix.accountKeyIndexes, 0)
        const mint = checked
          ? keyAt(ix.accountKeyIndexes, 1)
          : undefined
        const authority = keyAt(ix.accountKeyIndexes, checked ? 3 : 2)
        if (authority?.equals(fresh)) {
          if (outputAta && source?.equals(outputAta)) {
            fail("token transfer debits the output ATA — the swapped output must only ever be credited")
          }
          if (mint) {
            // A checked transfer names its mint: it must be the input mint.
            const inputMint =
              params.inputToken?.mint ??
              (params.inputMint === "SOL" ? WSOL_MINT : params.inputMint)
            if (mint.toBase58() !== inputMint) {
              fail(
                `token transfer moves mint ${mint.toBase58()}, not the approved input mint ${inputMint}`
              )
            }
          }
          if (inputAta && source?.equals(inputAta)) {
            const approved = params.inputToken?.amount ?? 0n
            if (amount > approved) {
              fail(
                `token transfer moves ${amount} of the input token, above the approved ${approved}`
              )
            }
          } else if (source?.equals(wsolAta)) {
            // wSOL spent directly: only the SOL input may fund it.
            if (amount > inputLamports) {
              fail(
                `token transfer moves ${amount} wSOL, above the approved SOL input ${inputLamports}`
              )
            }
          } else if (source != null) {
            fail(
              `token transfer moves ${amount} from an unexpected fresh-controlled account ${source.toBase58()}`
            )
          }
        } else if (involvesFresh) {
          fail("token transfer names the fresh address outside the authority slot")
        }
        continue
      }
      if (kind === TOKEN_CLOSE_ACCOUNT) {
        const account = keyAt(ix.accountKeyIndexes, 0)
        const dest = keyAt(ix.accountKeyIndexes, 1)
        const authority = keyAt(ix.accountKeyIndexes, 2)
        if (authority?.equals(fresh)) {
          // Only the standard unwrap: close fresh's wSOL ATA back to itself.
          if (!account?.equals(wsolAta) || !dest?.equals(fresh)) {
            fail("token close-account drains a fresh-controlled account")
          }
        } else if (involvesFresh) {
          fail("token close-account names the fresh address outside the authority slot")
        }
        continue
      }
      // Approve / revoke / burn / mint-to / authority / freeze / thaw: the
      // fresh key must never grant or mutate authority over its own accounts
      // inside a swap transaction.
      if (
        kind === TOKEN_APPROVE ||
        kind === TOKEN_REVOKE ||
        kind === TOKEN_SET_AUTHORITY ||
        kind === TOKEN_MINT_TO ||
        kind === TOKEN_BURN ||
        kind === TOKEN_FREEZE_ACCOUNT ||
        kind === TOKEN_THAW_ACCOUNT
      ) {
        if (involvesFresh) {
          fail(
            `token instruction ${kind} touches the fresh address (authority grant / burn / freeze)`
          )
        }
      }
      continue
    }

    if (programId.equals(ATA_PROGRAM)) {
      if (data.length < 1) continue
      const kind = data[0]
      if (kind === ATA_CREATE || kind === ATA_CREATE_IDEMPOTENT) {
        const payer = keyAt(ix.accountKeyIndexes, 0)
        const owner = keyAt(ix.accountKeyIndexes, 2)
        const mint = keyAt(ix.accountKeyIndexes, 3)
        if (payer?.equals(fresh)) {
          ataCreates += 1
          if (ataCreates > MAX_ROUTER_ATA_CREATES) {
            fail(`creates ${ataCreates} token accounts at the fresh address, above the limit of ${MAX_ROUTER_ATA_CREATES}`)
          }
          if (!owner?.equals(fresh)) {
            fail("associated-token create at the fresh address names a different owner")
          }
          const mintStr = mint?.toBase58()
          const allowed =
            mintStr === params.outputMint ||
            mintStr === WSOL_MINT ||
            (isNativeSolOutput(params.outputMint) && mintStr === WSOL_MINT)
          if (!allowed) {
            fail(
              `associated-token create at the fresh address is for mint ${mintStr}, not the swap output ${params.outputMint}`
            )
          }
        }
      }
      continue
    }

    // Every other program (aggregator, AMMs, compute budget, ...): amounts
    // are opaque at this layer and are verified by the simulation below.
  }
}

function parseTokenAmount(accountData: Uint8Array): bigint {
  // SPL token account layout: mint (32) | owner (32) | amount u64 LE (8) | ...
  if (accountData.length < 72) {
    fail("token account data too short to parse")
  }
  return readU64LE(accountData, 64)
}

/**
 * Full pre-sign validation: static shape checks plus a simulation of the
 * unsigned transaction with balance assertions. Throws on any violation.
 * Call after `routeSwap` returns and before `tx.sign([fresh])`.
 */
export async function validateSwapTransaction(
  connection: Connection,
  tx: VersionedTransaction,
  params: SwapTxValidationParams
): Promise<void> {
  const slippageBps = params.slippageBps ?? 100
  const minOut = minOutputAmount(params.expectedOutAmount, slippageBps)
  const accountKeys = await resolveAccountKeys(connection, tx.message)
  assertSwapTxShape(tx, accountKeys, params)

  const freshKey = params.fresh
  const outputIsSol = isNativeSolOutput(params.outputMint)

  // Pre-simulation state: fresh SOL + every SPL token account it owns.
  const [preSol, tokenAccounts] = await Promise.all([
    connection.getBalance(freshKey),
    connection.getParsedTokenAccountsByOwner(freshKey, {
      programId: TOKEN_PROGRAM
    })
  ])
  const preToken = new Map<string, { mint: string; amount: bigint }>()
  for (const { pubkey, account } of tokenAccounts.value) {
    const info = account.data.parsed?.info as
      | { mint?: string; tokenAmount?: { amount?: string } }
      | undefined
    if (!info?.mint || info.tokenAmount?.amount == null) {
      fail(`could not parse token account ${pubkey.toBase58()}`)
    }
    preToken.set(pubkey.toBase58(), {
      mint: info.mint,
      amount: BigInt(info.tokenAmount.amount)
    })
  }

  // The output ATA may not exist yet (the swap creates it) — request it
  // anyway so the simulation reports its post-execution balance.
  const outputAta =
    !outputIsSol
      ? associatedTokenAddress(freshKey, new PublicKey(params.outputMint))
      : null
  const addresses = [
    freshKey.toBase58(),
    ...preToken.keys(),
    ...(outputAta && !preToken.has(outputAta.toBase58())
      ? [outputAta.toBase58()]
      : [])
  ]

  const sim = await connection.simulateTransaction(tx, {
    sigVerify: false,
    commitment: "confirmed",
    accounts: { encoding: "base64", addresses }
  })
  if (sim.value.err) {
    fail(
      `router transaction failed simulation: ${JSON.stringify(sim.value.err)}`
    )
  }
  const postAccounts = sim.value.accounts
  if (!postAccounts || postAccounts.length !== addresses.length) {
    fail("simulation did not return balances for the requested accounts")
  }
  const postByAddress = new Map<string, { lamports: bigint; data: Uint8Array } | null>()
  addresses.forEach((addr, i) => {
    const entry = postAccounts[i]
    if (!entry) {
      postByAddress.set(addr, null)
      return
    }
    const raw =
      entry.data instanceof Uint8Array
        ? entry.data
        : Buffer.from(entry.data[0], "base64")
    postByAddress.set(addr, {
      lamports: BigInt(entry.lamports),
      data: new Uint8Array(raw)
    })
  })

  // Fresh SOL: may fall by the approved SOL input + fee/rent allowance, and
  // must rise by the slippage-protected minimum when the output is SOL.
  const postSolEntry = postByAddress.get(freshKey.toBase58())
  if (!postSolEntry) fail("simulation returned no balance for the fresh address")
  const minSolOut = outputIsSol ? minOut : 0n
  const minPostSol =
    BigInt(preSol) -
    params.inputLamports -
    SWAP_FEE_ALLOWANCE_LAMPORTS +
    minSolOut
  if (postSolEntry.lamports < minPostSol) {
    fail(
      `simulation leaves the fresh address with ${postSolEntry.lamports} lamports, below the ${minPostSol} minimum (approved input ${params.inputLamports} + fee allowance, output minimum ${minSolOut})`
    )
  }

  // Fresh token accounts: only the approved input ATA may fall, and only by
  // the approved amount. The output ATA must hold the minimum.
  const inputAtaStr =
    params.inputToken != null
      ? associatedTokenAddress(
          freshKey,
          new PublicKey(params.inputToken.mint)
        ).toBase58()
      : null
  for (const [addr, pre] of preToken) {
    const post = postByAddress.get(addr)
    const postAmount = post ? parseTokenAmount(post.data) : 0n
    const allowedDecrease =
      addr === inputAtaStr ? (params.inputToken?.amount ?? 0n) : 0n
    if (postAmount < pre.amount - allowedDecrease) {
      fail(
        `simulation drains token account ${addr} (${pre.mint}) from ${pre.amount} to ${postAmount}, above the approved decrease ${allowedDecrease}`
      )
    }
  }
  if (outputAta) {
    const post = postByAddress.get(outputAta.toBase58())
    const postAmount = post ? parseTokenAmount(post.data) : 0n
    if (postAmount < minOut) {
      fail(
        `simulation leaves the output ATA with ${postAmount}, below the slippage-protected minimum ${minOut} for ${params.outputMint}`
      )
    }
  }
}

/**
 * Post-confirmation second layer: read the ACTUAL landed output on-chain and
 * require it to clear the slippage-protected minimum before the swap is
 * recorded as settled. Call after `waitForSwapConfirmation`, before any
 * re-shield (which moves the output away).
 *
 * For a SOL output the caller passes the fresh SOL balance measured just
 * before the swap (`solBaseline`): the swap may have spent up to
 * `solAllowance` of it on fees/rent, and must have added at least `minOut`.
 * Without a baseline the check can only require the balance to clear `minOut`
 * outright, which is weak for small outputs — pass the baseline when known.
 */
export async function assertSwapOutputLanded(
  connection: Connection,
  fresh: PublicKey,
  outputMint: string,
  minOut: bigint,
  solBaseline?: { balance: bigint; allowance: bigint }
): Promise<void> {
  if (isNativeSolOutput(outputMint)) {
    const balance = BigInt(await connection.getBalance(fresh))
    const floor =
      solBaseline != null
        ? solBaseline.balance - solBaseline.allowance + minOut
        : minOut
    if (balance < floor) {
      throw new Error(
        `swap landed only ${balance} lamports of SOL at the fresh address, below the slippage-protected minimum ${floor} — the router output was not as quoted; funds remain at the fresh address`
      )
    }
    return
  }
  const ata = associatedTokenAddress(fresh, new PublicKey(outputMint))
  let landed: bigint
  try {
    const bal = await connection.getTokenAccountBalance(ata)
    landed = BigInt(bal.value.amount)
  } catch {
    throw new Error(
      `swap output never landed: no token account for ${outputMint} at the fresh address — the router output was not as quoted; funds remain at the fresh address`
    )
  }
  if (landed < minOut) {
    throw new Error(
      `swap landed only ${landed} of ${outputMint} at the fresh address, below the slippage-protected minimum ${minOut} — the router output was not as quoted; funds remain at the fresh address`
    )
  }
}
