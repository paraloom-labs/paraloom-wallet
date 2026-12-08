import { describe, expect, it } from "vitest"

import { pickSeedQuizDecoys } from "~lib/crypto/seedQuiz"

// #306: seed-verification quiz decoys must come from the full BIP-39
// wordlist, not from the user's seed phrase — otherwise the 9 plaintext
// grid words reveal the answer by elimination.
describe("seed quiz decoys (#306)", () => {
  it("draws decoys from the BIP-39 wordlist, not the seed", () => {
    const seed = [
      "zoo", "quick", "yellow", "brave", "anchor", "island",
      "mirror", "candle", "rocket", "garden", "willow", "thunder"
    ]
    const decoys = pickSeedQuizDecoys(["zoo"], 3)
    expect(decoys).toHaveLength(3)
    for (const d of decoys) {
      expect((bip39English() as string[]).includes(d)).toBe(true)
      expect(seed.includes(d)).toBe(false)
    }
  })

  it("excludes the excluded word and keeps options unique", () => {
    const decoys = pickSeedQuizDecoys(["zoo", "abandon"], 3)
    expect(decoys).not.toContain("zoo")
    expect(decoys).not.toContain("abandon")
    expect(new Set(decoys).size).toBe(3)
  })

  it("re-draws different decoys across attempts (reshuffle on retry)", () => {
    const seen = new Set<string>()
    for (let i = 0; i < 25; i++) {
      seen.add(pickSeedQuizDecoys(["zoo"], 3).join("|"))
    }
    // 2048-word pool: 25 draws colliding completely is essentially impossible.
    expect(seen.size).toBeGreaterThan(1)
  })
})

function bip39English(): string[] {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return require("bip39").wordlists.english
}
