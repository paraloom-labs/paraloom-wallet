import { describe, expect, it } from "vitest"

import {
  isWellFormedBody,
  isValidShieldedAddress,
  parseShieldedAddress,
  shieldedChecksum,
  withChecksum
} from "../lib/crypto/addressChecksum"

// A representative 128-hex body: box pubkey (64) + spend pubkey (64).
// Two distinct 32-byte keys: box pubkey then spend pubkey. They must differ —
// `parseShieldedAddress` rejects `boxPub === spendPub` (#256), and the previous
// fixture was one 16-hex block repeated eight times, which is the same 64-hex
// string twice.
const BODY128 = "0123456789abcdef".repeat(4) + "fedcba9876543210".repeat(4)
const ADDR = `paraloom1${withChecksum(BODY128)}`

describe("shielded address checksum (#781)", () => {
  it("accepts a correctly checksummed address and returns its body", () => {
    expect(isValidShieldedAddress(ADDR)).toBe(true)
    expect(parseShieldedAddress(ADDR)).toBe(BODY128)
  })

  it("rejects a one-character substitution in the body (the core #781 case)", () => {
    // Flip the first body hex digit; length is unchanged.
    const flipped = (BODY128[0] === "1" ? "2" : "1") + BODY128.slice(1)
    const bad = `paraloom1${flipped}${shieldedChecksum(BODY128)}`
    expect(bad.length).toBe(ADDR.length) // same length, only a typo
    expect(isValidShieldedAddress(bad)).toBe(false)
  })

  it("rejects two transposed characters in the body", () => {
    const arr = BODY128.split("")
    ;[arr[10], arr[11]] = [arr[11], arr[10]]
    const swapped = arr.join("")
    // Only swap if it actually changed something.
    if (swapped !== BODY128) {
      const bad = `paraloom1${swapped}${shieldedChecksum(BODY128)}`
      expect(isValidShieldedAddress(bad)).toBe(false)
    }
  })

  it("rejects a legacy checksum-less address (128-hex body, no checksum)", () => {
    expect(isValidShieldedAddress(`paraloom1${BODY128}`)).toBe(false)
  })

  it("rejects a wrong prefix and non-hex", () => {
    expect(isValidShieldedAddress(`solana1${withChecksum(BODY128)}`)).toBe(false)
    expect(isValidShieldedAddress(`paraloom1${"z".repeat(136)}`)).toBe(false)
  })

  it("round-trips: withChecksum then parse returns the same body", () => {
    expect(parseShieldedAddress(`paraloom1${withChecksum(BODY128)}`)).toBe(BODY128)
  })
})

// ---------------------------------------------------------------------------
// #256 — a valid checksum only proves the bytes are intact, not that the address
// can receive funds. Every case below passes the checksum and used to be
// accepted by `isValidShieldedAddress`, which gates every send.
// ---------------------------------------------------------------------------

describe("#256 degenerate addresses are rejected", () => {
  const body = (box: string, spend: string) => box + spend
  const ZERO = "0".repeat(64)
  const BOX = "aa".repeat(32)
  const SPEND = "bb".repeat(32)

  const address = (b: string) => "paraloom1" + b + shieldedChecksum(b)

  it("still accepts a normal distinct-key address", () => {
    const addr = address(body(BOX, SPEND))
    expect(parseShieldedAddress(addr)).toBe(body(BOX, SPEND))
    expect(isValidShieldedAddress(addr)).toBe(true)
  })

  it("rejects an all-zero box key (low-order X25519 point)", () => {
    // The ephemeral DH shared secret collapses, so the note is readable by
    // anyone — the check summed to a valid payment address.
    const addr = address(body(ZERO, SPEND))
    expect(parseShieldedAddress(addr)).toBeNull()
    expect(isValidShieldedAddress(addr)).toBe(false)
  })

  it("rejects an all-zero spend key (no Poseidon preimage)", () => {
    // The prover and the on-chain verifier both reject it, so the note can
    // never be spent.
    const addr = address(body(BOX, ZERO))
    expect(parseShieldedAddress(addr)).toBeNull()
    expect(isValidShieldedAddress(addr)).toBe(false)
  })

  it("rejects boxPub === spendPub (cross-primitive key reuse)", () => {
    const addr = address(body(BOX, BOX))
    expect(parseShieldedAddress(addr)).toBeNull()
    expect(isValidShieldedAddress(addr)).toBe(false)
  })

  it("rejects an all-zero body", () => {
    expect(isValidShieldedAddress(address(body(ZERO, ZERO)))).toBe(false)
  })

  it("normalises uppercase hex instead of returning it raw", () => {
    // The body was returned as-is, so two addresses for the same keys compared
    // unequal downstream depending on how the sender typed them.
    const lower = body(BOX, SPEND)
    const upper = lower.toUpperCase()
    expect(parseShieldedAddress(address(upper))).toBe(lower)
    expect(parseShieldedAddress(address(lower))).toBe(lower)
  })
})

describe("#256 checksum input must be a well-formed body", () => {
  it("rejects a short body instead of hashing a prefix", () => {
    // `Buffer.from("abc", "hex")` stops at the first non-hex character, so a
    // malformed body used to mint a checksum over different bytes than the
    // caller passed in.
    expect(() => shieldedChecksum("abc")).toThrow()
    expect(() => shieldedChecksum("aa".repeat(64) + "zz")).toThrow()
    expect(isWellFormedBody("aa".repeat(63))).toBe(false)
    expect(isWellFormedBody("aa".repeat(64) + "zz")).toBe(false)
  })

  it("accepts a 128-hex body", () => {
    expect(isWellFormedBody("aa".repeat(32) + "bb".repeat(32))).toBe(true)
  })
})
