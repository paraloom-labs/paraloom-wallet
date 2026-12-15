// Re-shield recovery used to scan only the 12 newest signatures of the
// fresh address, so 12 dust transfers permanently hid a landed deposit
// note (paraloom-core#1832). These tests pin the paged replacement: it
// finds the deposit behind the dust, stops at the swap signature that
// bounds the search, and — critically — reports `complete: false` when
// its cap cuts the scan short, so the caller cannot mistake "not found
// yet" for "no deposit landed" and close recovery on a dust balance.

import { describe, expect, it } from "vitest"
import { scanSignaturesForReshield, type SignatureEntry } from "../lib/paraloom/reshieldScan"

// A newest-first signature history with Solana `before` semantics:
// `before` is exclusive, pages come back newest first.
function fakeHistory(signatures: SignatureEntry[]) {
  const calls: { before: string | undefined; limit: number }[] = []
  const fetchPage = async (before: string | undefined, limit: number) => {
    calls.push({ before, limit })
    const start = before ? signatures.findIndex((s) => s.signature === before) + 1 : 0
    return signatures.slice(start, start + limit)
  }
  return { fetchPage, calls }
}

const sig = (signature: string): SignatureEntry => ({ signature })
const dust = (n: number) => Array.from({ length: n }, (_, i) => sig(`dust-${i}`))

describe("scanSignaturesForReshield", () => {
  it("finds a deposit pushed past the old 12-signature window by dust", async () => {
    // The exact #1832 attack: 12 dust transfers land after the deposit.
    const history = [...dust(12), sig("DEPOSIT"), sig("SWAP")]
    const { fetchPage, calls } = fakeHistory(history)
    const inspected: string[] = []
    const result = await scanSignaturesForReshield(
      fetchPage,
      async (signature) => {
        inspected.push(signature)
        return signature === "DEPOSIT" ? { signature } : null
      },
      { stopAtSignature: "SWAP", pageSize: 5 }
    )
    expect(result.found).toEqual({ signature: "DEPOSIT" })
    expect(result.complete).toBe(true)
    expect(inspected).toContain("DEPOSIT")
    // It really paged with `before` instead of stopping at one window.
    expect(calls.length).toBeGreaterThan(1)
    expect(calls[1].before).toBe("dust-4")
  })

  it("stops at the swap signature without inspecting it or anything older", async () => {
    const history = [sig("dust-0"), sig("SWAP"), sig("DEPOSIT")]
    const { fetchPage } = fakeHistory(history)
    const inspected: string[] = []
    const result = await scanSignaturesForReshield(
      fetchPage,
      async (signature) => {
        inspected.push(signature)
        return signature === "DEPOSIT" ? { signature } : null
      },
      { stopAtSignature: "SWAP", pageSize: 10 }
    )
    // A deposit older than the swap cannot be this output's re-shield.
    expect(result).toEqual({ found: null, complete: true, scanned: 2 })
    expect(inspected).toEqual(["dust-0"])
  })

  it("reports complete when the history is exhausted with no deposit", async () => {
    const { fetchPage } = fakeHistory([sig("dust-0"), sig("dust-1")])
    const result = await scanSignaturesForReshield(fetchPage, async () => null, {
      stopAtSignature: "SWAP",
      pageSize: 10
    })
    expect(result).toEqual({ found: null, complete: true, scanned: 2 })
  })

  it("reports incomplete at the cap instead of claiming no deposit", async () => {
    // More dust than the cap, deposit still hidden behind it: the caller
    // must leave recovery open rather than run Case B on a dust balance.
    const history = [...dust(30), sig("DEPOSIT"), sig("SWAP")]
    const { fetchPage } = fakeHistory(history)
    const result = await scanSignaturesForReshield(fetchPage, async () => null, {
      stopAtSignature: "SWAP",
      pageSize: 10,
      maxSignatures: 25
    })
    expect(result).toEqual({ found: null, complete: false, scanned: 25 })
  })

  it("still counts complete when the swap sits exactly at the cap", async () => {
    const history = [...dust(25), sig("SWAP")]
    const { fetchPage } = fakeHistory(history)
    const result = await scanSignaturesForReshield(fetchPage, async () => null, {
      stopAtSignature: "SWAP",
      pageSize: 10,
      maxSignatures: 25
    })
    expect(result).toEqual({ found: null, complete: true, scanned: 25 })
  })

  it("skips failed transactions without fetching their bodies", async () => {
    const history: SignatureEntry[] = [
      { signature: "failed", err: { InstructionError: [0, "Custom"] } },
      sig("DEPOSIT"),
      sig("SWAP")
    ]
    const { fetchPage } = fakeHistory(history)
    const inspected: string[] = []
    const result = await scanSignaturesForReshield(
      fetchPage,
      async (signature) => {
        inspected.push(signature)
        return signature === "DEPOSIT" ? { signature } : null
      },
      { stopAtSignature: "SWAP" }
    )
    expect(result.found).toEqual({ signature: "DEPOSIT" })
    expect(inspected).toEqual(["DEPOSIT"])
  })

  it("does not loop forever on a page that ignores `before`", async () => {
    const page = [sig("a"), sig("b")]
    const result = await scanSignaturesForReshield(
      async () => page,
      async () => null,
      { pageSize: 2 }
    )
    expect(result.complete).toBe(false)
    expect(result.found).toBeNull()
  })
})
