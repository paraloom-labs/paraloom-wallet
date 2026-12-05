import { describe, expect, it } from "vitest"

import {
  BIP39_ENGLISH_WORDLIST,
  buildOptions,
  pickDecoys
} from "~lib/quiz/seedQuiz"

// A realistic 12-word phrase (with a repeated word, as real mnemonics have).
const SEED = [
  "legal",
  "winner",
  "thank",
  "year",
  "wave",
  "sausage",
  "worth",
  "useful",
  "legal",
  "winner",
  "thank",
  "yellow"
]

describe("seed-phrase quiz decoys (#1782)", () => {
  it("draws decoys from the full BIP39 wordlist, never from the seed", () => {
    for (const correct of SEED) {
      const decoys = pickDecoys(correct, SEED, 3)
      expect(decoys).toHaveLength(3)
      expect(new Set(decoys).size).toBe(3) // distinct
      for (const d of decoys) {
        expect(BIP39_ENGLISH_WORDLIST).toContain(d)
        expect(SEED).not.toContain(d) // no seed word leaks into the options
        expect(d).not.toBe(correct)
      }
    }
  })

  it("excludes every seed word even when the pool is sampled many times", () => {
    for (let i = 0; i < 50; i++) {
      const decoys = pickDecoys(SEED[0], SEED, 3)
      expect(decoys.some((d) => SEED.includes(d))).toBe(false)
    }
  })

  it("is deterministic for a fixed RNG and varies with a different one", () => {
    const zero = () => 0
    const half = () => 0.5
    expect(pickDecoys(SEED[0], SEED, 3, zero)).toEqual(
      pickDecoys(SEED[0], SEED, 3, zero)
    )
    expect(pickDecoys(SEED[0], SEED, 3, zero)).not.toEqual(
      pickDecoys(SEED[0], SEED, 3, half)
    )
  })

  it("buildOptions returns the correct word plus all decoys exactly once", () => {
    const decoys = ["abandon", "ability", "able"]
    const options = buildOptions("legal", decoys)
    expect([...options].sort()).toEqual(
      ["abandon", "ability", "able", "legal"].sort()
    )
  })

  it("reshuffles options: a fresh round is not the same order", () => {
    // With a constant-0 RNG the Fisher-Yates order is a fixed permutation
    // that differs from the input order, so a wrong guess can no longer be
    // eliminated by remembering the previous round's layout.
    const decoys = ["abandon", "ability", "able"]
    const round1 = buildOptions("legal", decoys, () => 0)
    const round2 = buildOptions("legal", decoys, () => 0.999)
    expect(round1).not.toEqual(["legal", ...decoys])
    expect(round1).not.toEqual(round2)
    expect([...round2].sort()).toEqual([...round1].sort())
  })
})
