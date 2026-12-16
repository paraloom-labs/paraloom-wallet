import { describe, expect, it } from "vitest"

import {
  classifySignature,
  RESUME_GRACE_MS
} from "../lib/paraloom/swapReconcileClassify"

const OLD = RESUME_GRACE_MS + 1

describe("classifySignature", () => {
  it("treats a legacy row (no swapConfirmed field) as done, like before", () => {
    expect(
      classifySignature({
        swapConfirmed: undefined,
        signatureState: "unknown",
        ageMs: OLD
      })
    ).toBe("done")
  })

  it("treats a confirmed row as done", () => {
    expect(
      classifySignature({
        swapConfirmed: true,
        signatureState: "unknown",
        ageMs: 0
      })
    ).toBe("done")
  })

  it("does not touch a submitted row inside the grace window", () => {
    expect(
      classifySignature({
        swapConfirmed: false,
        signatureState: "unknown",
        ageMs: RESUME_GRACE_MS - 1
      })
    ).toBe("skip")
  })

  it("waits while the submitted signature is still in flight", () => {
    expect(
      classifySignature({
        swapConfirmed: false,
        signatureState: "pending",
        ageMs: OLD
      })
    ).toBe("skip")
  })

  it("marks a submitted signature that is now confirmed as done", () => {
    expect(
      classifySignature({
        swapConfirmed: false,
        signatureState: "confirmed",
        ageMs: OLD
      })
    ).toBe("done")
  })

  it("recovers a submitted signature that was never seen on-chain", () => {
    expect(
      classifySignature({
        swapConfirmed: false,
        signatureState: "unknown",
        ageMs: OLD
      })
    ).toBe("recover")
  })

  it("recovers a submitted signature that failed on-chain", () => {
    expect(
      classifySignature({
        swapConfirmed: false,
        signatureState: "failed",
        ageMs: OLD
      })
    ).toBe("recover")
  })
})
