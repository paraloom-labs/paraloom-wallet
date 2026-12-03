// Private swap-out outputs. A private swap leaves the bought token at a FRESH,
// unlinkable address whose key the wallet generated. That key never leaves the
// wallet, so it must be persisted here or the token would be unrecoverable.
// Stored in extension-local storage (not synced).

export interface SwapOutput {
  /** The fresh, unlinkable address holding the swapped token. */
  freshAddress: string
  /** Secret key (hex) of the fresh address — needed to move the token later. */
  freshSecretKeyHex: string
  /** Output mint (base58) or "SOL". */
  outputMint: string
  /** Output amount the route reported, in the out mint's base units. */
  outAmount: number
  /** The swap transaction signature. Empty until the swap leg completes; a
   *  non-empty value marks the swap done (used to find resumable strands). */
  swapSignature: string
  /** Whether the user asked to re-shield the bought token (a round trip). Saved
   *  so a resumed/recovered swap honors the original intent. */
  reshield?: boolean
  /** Set once the re-shield note has been persisted (either normally or via the
   *  recovery scan), so recovery does not re-scan a settled reshield each connect. */
  reshieldRecovered?: boolean
  createdAt: number
}

const KEY = "paraloom_swap_outputs"

// Upsert by freshAddress: the key is saved early (before the withdraw) so it can
// never be lost, then the same entry is updated with the realized amount +
// signature once the swap lands. Keyed on the address so the two writes collapse
// to one row.
export async function saveSwapOutput(output: SwapOutput): Promise<void> {
  const stored = await chrome.storage.local.get(KEY)
  const current = (stored[KEY] as SwapOutput[]) ?? []
  const i = current.findIndex((o) => o.freshAddress === output.freshAddress)
  if (i >= 0) current[i] = { ...current[i], ...output }
  else current.push(output)
  await chrome.storage.local.set({ [KEY]: current })
}

export async function listSwapOutputs(): Promise<SwapOutput[]> {
  const stored = await chrome.storage.local.get(KEY)
  return (stored[KEY] as SwapOutput[]) ?? []
}

// A row is safe to dismiss only once its funds are positively accounted for.
// `reshieldRecovered` is set (reshieldRecovery.ts) only after the re-shielded
// note has been persisted into the shielded store, so the fresh-address key is
// no longer the only copy of anything recoverable. Every other row — in-flight,
// landed-but-not-reshielded, or left "unresolved" by the reconciler — may still
// hold funds at the fresh address that only this row's key can move, so
// dismissing it would permanently strand those funds.
export function isDismissibleSwapOutput(o: SwapOutput): boolean {
  return o.reshieldRecovered === true
}

// Drop a swap row by its fresh address. Refuses (returns false, row untouched)
// unless the row is dismissible: the row is the only store of the fresh-address
// secret key, and deleting it while the reconciler has not positively accounted
// for the funds would permanently destroy the only recovery path for whatever
// sits at the fresh address. Returns true only when the row was removed.
export async function dismissSwapOutput(freshAddress: string): Promise<boolean> {
  const stored = await chrome.storage.local.get(KEY)
  const current = (stored[KEY] as SwapOutput[]) ?? []
  const row = current.find((o) => o.freshAddress === freshAddress)
  if (!row || !isDismissibleSwapOutput(row)) return false
  const next = current.filter((o) => o.freshAddress !== freshAddress)
  await chrome.storage.local.set({ [KEY]: next })
  return true
}
