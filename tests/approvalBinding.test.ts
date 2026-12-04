import { describe, expect, it } from "vitest"

import {
  connectionApprovalMatches,
  newApprovalId,
  sameSwapParams,
  swapApprovalMatches,
  type ApprovalParams
} from "../src/background/approvalBinding"

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const ORIGIN_A = "https://app.paraloom.io"
const ORIGIN_B = "https://evil.example"
const PARAMS: ApprovalParams = {
  outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  amountLamports: "10000000",
  reshield: true
}

describe("newApprovalId (#1775)", () => {
  it("returns UUIDs that never repeat across calls (no counter restart)", () => {
    const ids = new Set(Array.from({ length: 100 }, () => newApprovalId()))
    expect(ids.size).toBe(100)
    for (const id of ids) expect(id).toMatch(UUID_RE)
  })
})

describe("connectionApprovalMatches (#1775)", () => {
  const pending = { id: "11111111-1111-4111-8111-111111111111", origin: ORIGIN_A }

  it("accepts the exact id + origin the popup displayed", () => {
    expect(
      connectionApprovalMatches(pending, { id: pending.id, origin: ORIGIN_A })
    ).toBe(true)
  })

  it("rejects a stale window whose id was reused for a different origin", () => {
    // The #1775 scenario: worker respawn reused id 1 for origin B, while the
    // old window still shows origin A.
    expect(
      connectionApprovalMatches(
        { id: pending.id, origin: ORIGIN_B },
        { id: pending.id, origin: ORIGIN_A }
      )
    ).toBe(false)
  })

  it("rejects a stale id against the current pending request", () => {
    expect(
      connectionApprovalMatches(pending, { id: "stale-id", origin: ORIGIN_A })
    ).toBe(false)
  })

  it("rejects when nothing is pending", () => {
    expect(connectionApprovalMatches(null, { id: pending.id, origin: ORIGIN_A })).toBe(
      false
    )
    expect(
      connectionApprovalMatches(undefined, { id: pending.id, origin: ORIGIN_A })
    ).toBe(false)
  })
})

describe("swapApprovalMatches (#1775)", () => {
  const pending = {
    id: "22222222-2222-4222-8222-222222222222",
    origin: ORIGIN_A,
    params: PARAMS
  }

  it("accepts the exact id + origin + params the popup displayed", () => {
    expect(
      swapApprovalMatches(pending, {
        id: pending.id,
        origin: ORIGIN_A,
        params: { ...PARAMS }
      })
    ).toBe(true)
  })

  it("rejects a stale window approving a different swap that reused the id", () => {
    // W1 shows 0.01 SOL -> USDC; the current pending request is 5 SOL.
    const current = {
      ...pending,
      params: { ...PARAMS, amountLamports: "5000000000", reshield: false }
    }
    expect(
      swapApprovalMatches(current, {
        id: pending.id,
        origin: ORIGIN_A,
        params: { ...PARAMS }
      })
    ).toBe(false)
  })

  it("rejects when the origin differs", () => {
    expect(
      swapApprovalMatches(pending, {
        id: pending.id,
        origin: ORIGIN_B,
        params: { ...PARAMS }
      })
    ).toBe(false)
  })

  it("rejects when the output token differs", () => {
    expect(
      swapApprovalMatches(pending, {
        id: pending.id,
        origin: ORIGIN_A,
        params: { ...PARAMS, outputMint: "So11111111111111111111111111111111111111112" }
      })
    ).toBe(false)
  })

  it("rejects when the popup sends no params", () => {
    expect(
      swapApprovalMatches(pending, { id: pending.id, origin: ORIGIN_A })
    ).toBe(false)
  })

  it("rejects when nothing is pending", () => {
    expect(
      swapApprovalMatches(null, {
        id: pending.id,
        origin: ORIGIN_A,
        params: { ...PARAMS }
      })
    ).toBe(false)
  })
})

describe("sameSwapParams", () => {
  it("treats missing and undefined optionals as equal", () => {
    expect(sameSwapParams(PARAMS, { ...PARAMS, inputMint: undefined })).toBe(true)
    expect(
      sameSwapParams(
        { ...PARAMS, slippageBps: 50 },
        { ...PARAMS, slippageBps: 50 }
      )
    ).toBe(true)
    expect(
      sameSwapParams(
        { ...PARAMS, slippageBps: 50 },
        { ...PARAMS, slippageBps: 100 }
      )
    ).toBe(false)
  })
})
