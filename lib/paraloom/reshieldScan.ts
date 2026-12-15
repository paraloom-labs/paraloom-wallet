// Paged signature scan for re-shield recovery, deliberately free of the
// prover, wasm, and RPC imports so it can be unit-tested in a plain Node
// environment (paraloom-core#1832).
//
// Recovery used to read only the 12 newest signatures of the fresh address.
// That address is public on-chain, so anyone could push a landed-but-
// unpersisted `deposit_note_spl` out of that window with 12 dust transfers
// and the note would never appear in the wallet again. This scan pages
// `getSignaturesForAddress` with `before` instead, newest first, until the
// deposit is found, the swap signature that created the output is reached
// (the deposit, if it landed, is necessarily newer than the swap), or the
// address's history is exhausted.
//
// The scan is capped so a dust flood cannot make every popup open walk an
// unbounded history. Hitting the cap is reported as `complete: false`, NOT
// as "no deposit": the caller must not fall through to finishing the
// re-shield from whatever token balance remains (which may be attacker dust
// sitting on top of an already-landed deposit) and must not mark the output
// recovered, or the undiscovered note is closed off permanently.

export interface SignatureEntry {
  signature: string
  /** Non-null when the transaction failed; a failed tx cannot be the landed
   *  deposit, so it is skipped without fetching its body. */
  err?: unknown
}

export interface ReshieldScanResult<T> {
  /** The value `inspect` returned for the deposit signature, or null. */
  found: T | null
  /** True only when the scan positively covered every signature that could
   *  be the deposit: it found one, reached `stopAtSignature`, or exhausted
   *  the history. False when the cap (or a non-advancing page) cut it short,
   *  meaning a landed deposit may still be undiscovered. */
  complete: boolean
  /** Signatures examined (including skipped failures and the stop marker). */
  scanned: number
}

export interface ReshieldScanOptions {
  /** The swap transaction signature. Signatures at or older than it cannot
   *  be the re-shield deposit, so reaching it completes the scan. */
  stopAtSignature?: string
  /** Signatures per `getSignaturesForAddress` page. */
  pageSize?: number
  /** Hard cap on signatures examined before reporting `complete: false`. */
  maxSignatures?: number
}

export const RESHIELD_SCAN_PAGE_SIZE = 100
export const RESHIELD_SCAN_MAX_SIGNATURES = 1000

export async function scanSignaturesForReshield<T>(
  fetchPage: (before: string | undefined, limit: number) => Promise<SignatureEntry[]>,
  inspect: (signature: string) => Promise<T | null>,
  options: ReshieldScanOptions = {}
): Promise<ReshieldScanResult<T>> {
  const pageSize = options.pageSize ?? RESHIELD_SCAN_PAGE_SIZE
  const maxSignatures = options.maxSignatures ?? RESHIELD_SCAN_MAX_SIGNATURES
  let before: string | undefined
  let scanned = 0

  for (;;) {
    if (scanned >= maxSignatures) {
      // One-entry probe so a history that ends (or reaches the swap) exactly
      // at the cap still counts as complete instead of blocking recovery
      // forever on a boundary case.
      const probe = await fetchPage(before, 1)
      const complete =
        probe.length === 0 ||
        (!!options.stopAtSignature && probe[0].signature === options.stopAtSignature)
      return { found: null, complete, scanned }
    }
    const limit = Math.min(pageSize, maxSignatures - scanned)
    const page = await fetchPage(before, limit)
    if (page.length === 0) {
      return { found: null, complete: true, scanned }
    }

    for (const entry of page) {
      scanned++
      if (options.stopAtSignature && entry.signature === options.stopAtSignature) {
        return { found: null, complete: true, scanned }
      }
      if (entry.err) continue
      const found = await inspect(entry.signature)
      if (found) return { found, complete: true, scanned }
    }

    // A short page is the end of the address's history.
    if (page.length < limit) {
      return { found: null, complete: true, scanned }
    }
    const last = page[page.length - 1].signature
    // A page that does not advance past `before` would loop forever on the
    // same signatures; report the scan as incomplete rather than spin.
    if (last === before) {
      return { found: null, complete: false, scanned }
    }
    before = last
  }
}
