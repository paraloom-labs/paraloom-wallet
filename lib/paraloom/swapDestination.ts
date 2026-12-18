// Where the output of a private swap ends up. One place, so the approval screen
// and the background can never disagree again (paraloom-core #1780).
//
// The background resolves the defaults per path:
//   src/background/index.ts:905  token-input swap -> reshield ?? true
//   src/background/index.ts:943  native SOL swap  -> reshield ?? false

export const NATIVE_SOL = "SOL"
export const WSOL_MINT = "So11111111111111111111111111111111111111112"

export interface ReshieldParams {
  reshield?: boolean
  inputMint?: string
}

/** True when the swap output is re-shielded into the pool. */
export function resolvesReshield(params: ReshieldParams): boolean {
  if (params.reshield !== undefined) return params.reshield
  const mint = params.inputMint
  // No mint means no token input, so the background takes the native path.
  return mint !== undefined && mint !== NATIVE_SOL && mint !== WSOL_MINT
}

/** The sentence the approval screen shows about the destination. */
export function destinationText(params: ReshieldParams): string {
  return resolvesReshield(params)
    ? "The result is re-shielded back into your Paraloom balance."
    : "The result stays at that address (it is not re-shielded)."
}
