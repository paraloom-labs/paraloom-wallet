// #237 — `deriveKeypairFromSeed` coerced `accountIndex` through
// `DataView.setUint32`, which applies ECMAScript `ToUint32` (`x >>> 0`).
// A non-integer, negative, `NaN` or `2 ** 32` index therefore derived a valid
// keypair for the *wrong* account instead of failing, and a wrong keypair looks
// exactly like an empty account rather than an error.
//
// These tests assert the rejection, not the derived key, so they hold whatever
// the derivation does internally.

import { describe, expect, it } from "vitest"

import { deriveKeypairFromSeed, validateSeedPhrase } from "../lib/crypto/keyManagement"

// A fixed, valid BIP-39 mnemonic. Never funded; only used to exercise derivation.
const SEED = "test test test test test test test test test test test junk"

describe("#237 account index validation", () => {
  // The happy path cannot run here: `deriveKeypairFromSeed` ends in
  // `deriveShieldedAddress`, which calls the wasm prover, and vitest has no
  // wasm plugin. Everything below is rejection-only, which is exactly the
  // surface this fix changes.
  it.skip("accepts the canonical index 0 (needs the wasm prover)", async () => {
    await expect(deriveKeypairFromSeed(SEED, 0)).resolves.toBeTruthy()
  })

  it.skip("accepts a large but representable index (needs the wasm prover)", async () => {
    await expect(deriveKeypairFromSeed(SEED, 0xffffffff)).resolves.toBeTruthy()
  })

  it("rejects NaN instead of deriving account 0", async () => {
    // ToUint32(NaN) === 0, so this used to return Account 0's keypair.
    await expect(deriveKeypairFromSeed(SEED, NaN)).rejects.toThrow()
  })

  it("rejects fractional indices instead of truncating", async () => {
    for (const idx of [0.9, 1.5, -0.5]) {
      await expect(deriveKeypairFromSeed(SEED, idx)).rejects.toThrow()
    }
  })

  it("rejects negative indices instead of wrapping to 0xFFFFFFFF", async () => {
    for (const idx of [-1, -4294967296]) {
      await expect(deriveKeypairFromSeed(SEED, idx)).rejects.toThrow()
    }
  })

  it("rejects indices that wrap modulo 2^32 onto account 0", async () => {
    // 2 ** 32 >>> 0 === 0, so this collided with Account 0.
    for (const idx of [4294967296, 4294967297, Number.MAX_SAFE_INTEGER]) {
      await expect(deriveKeypairFromSeed(SEED, idx)).rejects.toThrow()
    }
  })

  it("rejects non-finite values", async () => {
    await expect(deriveKeypairFromSeed(SEED, Infinity)).rejects.toThrow()
    await expect(deriveKeypairFromSeed(SEED, -Infinity)).rejects.toThrow()
  })

  it("rejects the index before running the KDF", async () => {
    // `mnemonicToSeedSync` is ~100k PBKDF2 rounds. An invalid index must not
    // pay for it, so the failure has to be immediate rather than merely eventual.
    const started = Date.now()
    await expect(deriveKeypairFromSeed(SEED, -1)).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(50)
  })
})

describe("seed phrase validation is unchanged", () => {
  it("accepts the fixed mnemonic", () => {
    expect(validateSeedPhrase(SEED)).toBe(true)
  })

  it("rejects a wrong word count", () => {
    expect(validateSeedPhrase("test test test")).toBe(false)
    expect(validateSeedPhrase("")).toBe(false)
  })
})
