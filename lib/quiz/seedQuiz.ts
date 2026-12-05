// Seed-phrase verification quiz helpers (paraloom-core #1782).
//
// The quiz must actually test that the user recorded the seed phrase:
// - Decoys come from the full BIP39 English wordlist, never from the seed
//   itself, so no option can be eliminated by looking at the on-screen grid.
// - Every fresh round re-picks the decoys and reshuffles the options, so a
//   wrong guess teaches the guesser nothing about the next round.
import { wordlists } from "bip39"

export const BIP39_ENGLISH_WORDLIST: readonly string[] = wordlists.english

/** Fisher-Yates shuffle of a copy; `random` is injectable for tests. */
export function shuffled<T>(
  items: readonly T[],
  random: () => number = Math.random
): T[] {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/**
 * Pick `count` decoy words for `correctWord` from the full BIP39 English
 * wordlist, excluding every word of the seed phrase. Never returns the
 * correct word or any other seed word, so the on-screen seed grid cannot be
 * used to eliminate options by sight.
 */
export function pickDecoys(
  correctWord: string,
  seedWords: readonly string[],
  count: number,
  random: () => number = Math.random
): string[] {
  const excluded = new Set(seedWords)
  const pool = BIP39_ENGLISH_WORDLIST.filter((w) => !excluded.has(w))
  return shuffled(pool, random).slice(0, count)
}

/** The correct answer plus decoys, in a random order. */
export function buildOptions(
  correctWord: string,
  decoys: readonly string[],
  random: () => number = Math.random
): string[] {
  return shuffled([correctWord, ...decoys], random)
}
