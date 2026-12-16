// Pure classification for the swap reconciler, split out so it carries no heavy
// imports (prover / wasm) and can be unit-tested in isolation. See
// swapReconcile.ts for how each verdict is acted on.

// A swap younger than this may still be in flight; do not touch it. Matches the
// page-side swap timeout budget with headroom.
export const RESUME_GRACE_MS = 120_000
// Below this the fresh address never received the withdraw (only rent dust), so
// the input note is still unspent and safe in the pool. Mirrors the swap
// overhead reserve in privateSwap.
export const RESUME_MIN_LAMPORTS = 6_000_000n

/** Wrapped-SOL mint. The swaps app sends this as `outputMint` for a SOL output
 *  (not the literal "SOL"), and Jupiter unwraps it to native SOL on the way out.
 *  Both spellings must count as native SOL so a token->SOL round trip re-shields
 *  a native note (and displays as SOL) instead of mis-handling it as an SPL. */
export const WSOL_MINT = "So11111111111111111111111111111111111111112"

/** True when `outputMint` denotes native SOL (the literal "SOL" or the wrapped
 *  mint). Kept here (no heavy imports) so it is unit-testable. */
export function isNativeSolOutput(mint: string): boolean {
  return mint === "SOL" || mint === WSOL_MINT
}

export type StrandAction = "skip" | "resume" | "landed" | "unresolved"

export type SignatureVerdict = "done" | "pending" | "recover" | "skip"

/// Decide what a submitted swap signature means.
///  - done:    confirmed on-chain, or a legacy row (no swapConfirmed field) where
///             the signature was historically the completion marker.
///  - pending: submitted and still inside the grace window or still in flight.
///  - recover: submitted, unconfirmed after the grace window, and failed or never
///             seen on-chain -> let the balance-based recovery path decide.
///  - skip:    nothing to do for this row right now.
export function classifySignature(args: {
  swapConfirmed: boolean | undefined
  signatureState: "confirmed" | "pending" | "failed" | "unknown"
  ageMs: number
}): SignatureVerdict {
  if (args.swapConfirmed === undefined) return "done"
  if (args.swapConfirmed) return "done"
  if (args.ageMs < RESUME_GRACE_MS) return "skip"
  if (args.signatureState === "confirmed") return "done"
  if (args.signatureState === "pending") return "skip"
  return "recover"
}

/// Decide what to do with a stranded swap row from its on-chain footprint.
///  - skip:       already recorded, or still inside the in-flight grace window.
///  - resume:     the fresh address holds swappable SOL → finish the swap leg.
///  - landed:     SOL is gone but the bought token sits there → record it done.
///  - unresolved: nothing recoverable → leave for the user to dismiss manually.
export function classifyStrand(args: {
  hasSignature: boolean
  ageMs: number
  solLamports: bigint
  tokenAmount: bigint
}): StrandAction {
  if (args.hasSignature) return "skip"
  if (args.ageMs < RESUME_GRACE_MS) return "skip"
  if (args.solLamports > RESUME_MIN_LAMPORTS) return "resume"
  if (args.tokenAmount > 0n) return "landed"
  return "unresolved"
}
