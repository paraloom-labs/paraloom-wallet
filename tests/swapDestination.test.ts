import { describe, expect, it } from "vitest"

import {
  destinationText,
  NATIVE_SOL,
  resolvesReshield,
  WSOL_MINT,
} from "../lib/paraloom/swapDestination"

const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"

describe("swap destination (#1780)", () => {
  it("re-shields a token-input swap when the dapp omits reshield", () => {
    // src/background/index.ts:905 -> reshield ?? true
    expect(resolvesReshield({ inputMint: USDC })).toBe(true)
    expect(destinationText({ inputMint: USDC })).toContain("re-shielded")
  })

  it("keeps a native SOL swap unshielded by default", () => {
    // src/background/index.ts:943 -> reshield ?? false
    expect(resolvesReshield({ inputMint: NATIVE_SOL })).toBe(false)
    expect(resolvesReshield({ inputMint: WSOL_MINT })).toBe(false)
    expect(destinationText({ inputMint: NATIVE_SOL })).toContain("stays at that address")
  })

  it("honours an explicit choice over the default", () => {
    expect(resolvesReshield({ reshield: false, inputMint: USDC })).toBe(false)
    expect(resolvesReshield({ reshield: true, inputMint: NATIVE_SOL })).toBe(true)
  })

  it("treats a missing mint like the native path", () => {
    expect(resolvesReshield({})).toBe(false)
  })
})
