// Pure settlement-confirmation helper, deliberately free of the prover, wasm, and
// RPC imports so it can be unit-tested in a plain Node environment. Given a way to
// read the current on-chain leaves, it waits for a target output commitment to
// appear — the atomic signal that a transact settled (the same instruction that
// appends the output commitments records the input nullifiers), so a caller can
// mark the spent inputs only once the commitment is present (paraloom-core#792).

export interface LeafRef {
  commitmentHex: string
}

export interface ConfirmDeps {
  /// Deterministic seams for tests; default to real timers/clock in production.
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

// Poll `fetchLeaves` until `commitmentHex` is among the leaves (→ true) or the
// timeout elapses (→ false). A throw from `fetchLeaves` is treated as a transient
// RPC error and retried until the deadline, never as a settlement failure.
const COMMITMENT_HEX_LENGTH = 64
const DEFAULT_POLL_MS = 2000

/// Normalise a commitment to the form `fetchV3Leaves` emits, so a caller that
/// holds an uppercase or 0x-prefixed copy still matches. Returns null when the
/// value cannot be a 32-byte commitment at all.
function normaliseCommitment(hex: string): string | null {
  const stripped = hex.trim().replace(/^0x/i, "")
  if (stripped.length !== COMMITMENT_HEX_LENGTH) return null
  if (!/^[0-9a-fA-F]+$/.test(stripped)) return null
  return stripped.toLowerCase()
}

export async function confirmCommitmentInTree(
  fetchLeaves: () => Promise<LeafRef[]>,
  commitmentHex: string,
  timeoutMs: number,
  pollMs: number,
  deps: ConfirmDeps = {}
): Promise<boolean> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)))
  const now = deps.now ?? (() => Date.now())

  // Leaves come from `Buffer.toString("hex")`, which is always lowercase. Compare
  // in that form: an uppercase caller value used to never match, so a settled
  // transact timed out after the full 150s and its spent notes stayed unspent.
  const target = normaliseCommitment(commitmentHex)
  if (target === null) {
    // Not a commitment: an empty string used to match any empty leaf stub and
    // report a settlement that never happened. Fail closed instead of polling.
    return false
  }

  // A non-positive or non-finite poll interval would spin on `fetchV3Leaves`
  // (a full history scan) without yielding, so fall back to the default.
  const interval = Number.isFinite(pollMs) && pollMs > 0 ? pollMs : DEFAULT_POLL_MS

  const deadline = now() + timeoutMs
  for (;;) {
    try {
      const leaves = await fetchLeaves()
      if (
        leaves.some(
          (l) => normaliseCommitment(l.commitmentHex) === target
        )
      ) {
        return true
      }
    } catch {
      // A transient RPC error mid-rebuild is not a settlement failure — keep
      // polling until the deadline rather than declaring the spend unsettled.
    }
    if (now() >= deadline) return false
    // Clamp the final wait to the remaining budget: sleeping the full interval
    // ran past the deadline and then issued one more `fetchLeaves()` call that
    // could only ever return false, costing a needless history scan.
    const remaining = deadline - now()
    await sleep(Math.min(interval, Math.max(remaining, 0)))
  }
}
