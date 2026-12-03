import {
  dismissSwapOutput,
  isDismissibleSwapOutput,
  listSwapOutputs,
  saveSwapOutput,
  type SwapOutput
} from "~lib/paraloom/swapOutputs"
import { beforeEach, describe, expect, it } from "vitest"
import { installFakeChrome } from "./support/chromeStorage"

// paraloom-core #1766: dismissSwapOutput used to delete any swap row, and the
// row is the only store of the fresh-address secret key. Dismissing a row the
// reconciler has not positively accounted for permanently strands whatever sits
// at the fresh address. Only a row whose funds are provably back in the pool
// (reshieldRecovered) may be dismissed.

function row(overrides: Partial<SwapOutput> = {}): SwapOutput {
  return {
    freshAddress: "Fresh111111111111111111111111111111111111111",
    freshSecretKeyHex: "aa".repeat(32),
    outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    outAmount: 0,
    swapSignature: "",
    createdAt: 1,
    ...overrides
  }
}

beforeEach(() => {
  installFakeChrome()
})

describe("isDismissibleSwapOutput", () => {
  it("is false for a pending row with no signature", () => {
    expect(isDismissibleSwapOutput(row())).toBe(false)
  })

  it("is false for a landed row whose reshield never recovered", () => {
    expect(
      isDismissibleSwapOutput(
        row({ swapSignature: "sig-landed", outAmount: 597800 })
      )
    ).toBe(false)
  })

  it("is false for a reshield-intended row still awaiting recovery", () => {
    expect(
      isDismissibleSwapOutput(
        row({ swapSignature: "sig-landed", outAmount: 597800, reshield: true })
      )
    ).toBe(false)
  })

  it("is true once the reshield note is recovered into the pool", () => {
    expect(
      isDismissibleSwapOutput(
        row({
          swapSignature: "sig-landed",
          outAmount: 597800,
          reshield: true,
          reshieldRecovered: true
        })
      )
    ).toBe(true)
  })
})

describe("dismissSwapOutput", () => {
  it("refuses an unresolved pending row and keeps the fresh key", async () => {
    const pending = row()
    await saveSwapOutput(pending)
    expect(await dismissSwapOutput(pending.freshAddress)).toBe(false)
    const kept = await listSwapOutputs()
    expect(kept).toHaveLength(1)
    expect(kept[0].freshSecretKeyHex).toBe(pending.freshSecretKeyHex)
  })

  it("refuses a landed-but-not-reshielded row and keeps the fresh key", async () => {
    const landed = row({ swapSignature: "sig-landed", outAmount: 597800 })
    await saveSwapOutput(landed)
    expect(await dismissSwapOutput(landed.freshAddress)).toBe(false)
    expect(await listSwapOutputs()).toHaveLength(1)
  })

  it("removes a reshield-recovered row and returns true", async () => {
    const recovered = row({
      swapSignature: "sig-landed",
      outAmount: 597800,
      reshield: true,
      reshieldRecovered: true
    })
    const other = row({
      freshAddress: "Other1111111111111111111111111111111111111111"
    })
    await saveSwapOutput(recovered)
    await saveSwapOutput(other)
    expect(await dismissSwapOutput(recovered.freshAddress)).toBe(true)
    const kept = await listSwapOutputs()
    expect(kept).toHaveLength(1)
    expect(kept[0].freshAddress).toBe(other.freshAddress)
  })

  it("is a no-op for an unknown address and leaves the store untouched", async () => {
    const kept = row()
    await saveSwapOutput(kept)
    expect(await dismissSwapOutput("Nope11111111111111111111111111111111111111111")).toBe(
      false
    )
    expect(await listSwapOutputs()).toHaveLength(1)
  })
})
