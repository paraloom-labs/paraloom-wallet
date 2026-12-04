// Approval-request binding (paraloom-core#1775).
//
// Approval ids used to be per-worker counters (`connectionIdCounter` /
// `swapIdCounter`) restarting at 1 on every MV3 service-worker respawn, while
// approval windows outlive the worker — so a stale window could approve a
// *different* request that reused the same id (e.g. approve a 5 SOL swap while
// showing 0.01 SOL). Ids are now `crypto.randomUUID()` values, unique across
// worker lifetimes, and the popup echoes back the origin (and, for swaps, the
// exact params it displayed); the background only resolves the pending request
// when everything the user saw matches what is pending.

export interface ApprovalParams {
  outputMint: string
  inputMint?: string
  amountLamports: string
  slippageBps?: number
  reshield?: boolean
}

/** A fresh approval id, unique across MV3 worker lifetimes. */
export function newApprovalId(): string {
  return crypto.randomUUID()
}

/** The pending connection is the one the user saw: same id AND same origin. */
export function connectionApprovalMatches(
  pending: { id: string; origin: string } | null | undefined,
  message: { id?: unknown; origin?: unknown }
): boolean {
  return !!pending && pending.id === message.id && pending.origin === message.origin
}

function sameOptional<T>(a: T | undefined, b: T | undefined): boolean {
  return (a ?? undefined) === (b ?? undefined)
}

/** Field-by-field: the params the popup displayed must be the pending ones. */
export function sameSwapParams(
  a: ApprovalParams,
  b: ApprovalParams | null | undefined
): boolean {
  if (!b) return false
  return (
    a.outputMint === b.outputMint &&
    sameOptional(a.inputMint, b.inputMint) &&
    a.amountLamports === b.amountLamports &&
    sameOptional(a.slippageBps, b.slippageBps) &&
    sameOptional(a.reshield, b.reshield)
  )
}

/** The pending swap is the one the user saw: same id, origin, and params. */
export function swapApprovalMatches(
  pending: { id: string; origin: string; params: ApprovalParams } | null,
  message: { id?: unknown; origin?: unknown; params?: unknown }
): boolean {
  if (!pending) return false
  if (pending.id !== message.id || pending.origin !== message.origin) return false
  return sameSwapParams(pending.params, message.params as ApprovalParams)
}
