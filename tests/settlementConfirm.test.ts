import { describe, expect, it } from "vitest"

import {
  confirmCommitmentInTree,
  type LeafRef
} from "../lib/paraloom/settlementConfirm"

const TARGET = "aa".repeat(32)
const OTHER = "bb".repeat(32)

// A deterministic clock: `now()` advances by `pollMs` on every `sleep`, so a
// timeout is reached in a fixed number of polls with no real waiting.
function fakeClock(pollMs: number) {
  let t = 0
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms
    },
    _pollMs: pollMs
  }
}

describe("confirmCommitmentInTree", () => {
  it("returns true when the commitment is already in the tree", async () => {
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async () => [{ commitmentHex: OTHER }, { commitmentHex: TARGET }],
      TARGET,
      10_000,
      1000,
      clock
    )
    expect(settled).toBe(true)
  })

  it("returns true once the commitment appears on a later poll", async () => {
    let calls = 0
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async (): Promise<LeafRef[]> => {
        calls += 1
        // Not there for the first two rebuilds, then it lands.
        return calls >= 3 ? [{ commitmentHex: TARGET }] : [{ commitmentHex: OTHER }]
      },
      TARGET,
      10_000,
      1000,
      clock
    )
    expect(settled).toBe(true)
    expect(calls).toBe(3)
  })

  it("returns false when the commitment never lands before the timeout", async () => {
    let calls = 0
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async () => {
        calls += 1
        return [{ commitmentHex: OTHER }]
      },
      TARGET,
      3000,
      1000,
      clock
    )
    // The core guard: a spend that never settles must report NOT settled, so the
    // caller leaves the inputs spendable instead of hiding them (#792).
    expect(settled).toBe(false)
    // Polls at t=0,1000,2000,3000 — the t=3000 check hits the deadline and stops.
    expect(calls).toBe(4)
  })

  it("treats a transient fetch error as a retry, not a settlement failure", async () => {
    let calls = 0
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async () => {
        calls += 1
        if (calls === 1) throw new Error("RPC 500")
        return [{ commitmentHex: TARGET }]
      },
      TARGET,
      10_000,
      1000,
      clock
    )
    expect(settled).toBe(true)
    expect(calls).toBe(2)
  })
})

// ---------------------------------------------------------------------------
// #238 — four defects in the same loop
//
// 1. hex comparison was case-sensitive, so a caller's uppercase commitment never
//    matched the lowercase leaves from `Buffer.toString("hex")`
// 2. an empty commitment matched any empty leaf stub
// 3. `pollMs <= 0` busy-spun on a full history scan
// 4. the final sleep ran past the deadline and then issued one extra fetch
// ---------------------------------------------------------------------------

describe("#238 commitment matching and polling", () => {
  it("matches an uppercase target against lowercase leaves", async () => {
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async () => [{ commitmentHex: TARGET }],
      TARGET.toUpperCase(),
      10_000,
      1000,
      clock
    )
    expect(settled).toBe(true)
  })

  it("matches a 0x-prefixed target", async () => {
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async () => [{ commitmentHex: TARGET }],
      "0x" + TARGET,
      10_000,
      1000,
      clock
    )
    expect(settled).toBe(true)
  })

  it("still matches case-insensitively in the leaves themselves", async () => {
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async () => [{ commitmentHex: TARGET.toUpperCase() }],
      TARGET,
      10_000,
      1000,
      clock
    )
    expect(settled).toBe(true)
  })

  it("never reports settlement for an empty commitment", async () => {
    // Used to match any leaf whose commitmentHex was also "", which reads as a
    // settled transact that never happened — the wallet would then mark inputs
    // spent and drop the change note.
    const clock = fakeClock(1000)
    const settled = await confirmCommitmentInTree(
      async () => [{ commitmentHex: "" }, { commitmentHex: "" }],
      "",
      10_000,
      1000,
      clock
    )
    expect(settled).toBe(false)
  })

  it("rejects malformed commitments without polling at all", async () => {
    for (const bad of ["", "zz", TARGET.slice(0, 62), TARGET + "aa"]) {
      let fetches = 0
      const clock = fakeClock(1000)
      const settled = await confirmCommitmentInTree(
        async () => {
          fetches++
          return [{ commitmentHex: TARGET }]
        },
        bad,
        10_000,
        1000,
        clock
      )
      expect(settled).toBe(false)
      expect(fetches).toBe(0)
    }
  })

  it("does not busy-spin when pollMs is non-positive", async () => {
    // `sleep(0)` yielded immediately, so this loop ran the fetch thousands of
    // times on the real clock. Count the iterations instead of the wall time.
    let fetches = 0
    const settled = await confirmCommitmentInTree(
      async () => {
        fetches++
        return [{ commitmentHex: OTHER }]
      },
      TARGET,
      5000,
      0,
      {
        now: (() => {
          let t = 0
          return () => (t += 1000)
        })(),
        sleep: async () => {}
      }
    )
    expect(settled).toBe(false)
    // One fetch per poll, at the default interval rather than a tight loop.
    expect(fetches).toBeLessThanOrEqual(3)
  })

  it("does not fetch after the deadline has elapsed", async () => {
    // The old loop slept the full interval even when it overshot the deadline,
    // then ran one more full history scan that could only return false.
    const clock = fakeClock(1000)
    let fetches = 0
    const settled = await confirmCommitmentInTree(
      async () => {
        fetches++
        return [{ commitmentHex: OTHER }]
      },
      TARGET,
      2500, // 2.5 polls: an interval of 1000 overshoots on the third
      1000,
      clock
    )
    expect(settled).toBe(false)
    // Correct: fetches at t=0, 1000, 2000, then the final one lands exactly on
    // the deadline at 2500 and returns without sleeping again. The old loop
    // slept the full 1000 past the deadline and then fetched a fifth time.
    expect(fetches).toBe(4)
  })
})
