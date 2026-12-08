import { wordlists } from "bip39"

/**
 * Pick `count` decoy words for the seed-verification quiz (#306).
 *
 * The decoys are drawn from the full BIP-39 English wordlist — not from the
 * user's seed phrase. Drawing them from the seed itself made the quiz
 * solvable by pure elimination: the quiz screen shows the 9 non-hidden seed
 * words in plaintext, and every decoy was one of those displayed words, so
 * the correct answer was the only option not visibly present in the grid.
 * Whole-wordlist decoys restore the intended 1/4 (per question) odds and,
 * because the pool is 2048 words, the same (correct, decoys) tuple can be
 * re-drawn on retry — which is what reshuffles a failed attempt into a
 * genuinely different question.
 *
 * `exclude` removes words already offered for this question (the correct
 * word on the first attempt) so the options stay unique.
 *
 * Lives in its own module (not keyManagement.ts) so the onboarding quiz and
 * its tests do not pull in the wasm prover chain.
 */
export function pickSeedQuizDecoys(exclude: string[], count: number): string[] {
  const excluded = new Set(exclude)
  const pool = (wordlists.english as string[]).filter(
    (word) => !excluded.has(word)
  )
  // Fisher-Yates partial shuffle over the filtered pool.
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
  }
  return pool.slice(0, count)
}
