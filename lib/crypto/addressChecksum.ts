import { sha256 } from "@noble/hashes/sha256"

// A v2 shielded address is `paraloom1` + a 128-hex body (box pubkey 64 hex +
// spend pubkey 64 hex) + an 8-hex checksum. The checksum closes #781: the body
// carries no self-describing structure, so a length-preserving typo (one wrong
// character, or two swapped) used to pass a length-only check and strand the
// transfer at an address that decrypts to nothing spendable, with no recovery.
// The checksum makes such a typo fail validation before anything is sent.
export const SHIELDED_BODY_HEX = 128
export const SHIELDED_CHECKSUM_HEX = 8

// 8-hex checksum over the 64 raw payload bytes (box || spend): the first 4 bytes
// of their SHA-256, Bitcoin-style. 32 bits, so a random corruption slips through
// only ~1 in 4 billion.
/// True when `bodyHex` is exactly 128 hex characters.
///
/// `Buffer.from(x, "hex")` silently truncates at the first non-hex character and
/// accepts odd lengths, so `withChecksum` used to mint a checksum over a
/// different byte string than the caller passed in — an address that validates
/// but encodes something else.
export function isWellFormedBody(bodyHex: string): boolean {
  return new RegExp(`^[0-9a-fA-F]{${SHIELDED_BODY_HEX}}$`).test(bodyHex)
}

export function shieldedChecksum(bodyHex: string): string {
  if (!isWellFormedBody(bodyHex)) {
    throw new Error(
      `shielded body must be ${SHIELDED_BODY_HEX} hex characters, got ${bodyHex.length}`
    )
  }
  const bytes = Uint8Array.from(Buffer.from(bodyHex, "hex"))
  return Buffer.from(sha256(bytes).slice(0, 4)).toString("hex")
}

// Append the checksum to a 128-hex body, producing the address suffix after the
// `paraloom1` prefix.
export function withChecksum(bodyHex: string): string {
  return bodyHex + shieldedChecksum(bodyHex)
}

// Validate a full `paraloom1…` address and return its 128-hex body, or null if
// the prefix, length, hex, or checksum is wrong. A checksum-less legacy address
// (128-hex body, no checksum) is rejected by design: accepting it would let the
// exact typo this guards against back in.
export function parseShieldedAddress(addr: string): string | null {
  if (!addr.startsWith("paraloom1")) return null
  const rest = addr.slice("paraloom1".length)
  if (rest.length !== SHIELDED_BODY_HEX + SHIELDED_CHECKSUM_HEX) return null
  if (!/^[0-9a-fA-F]+$/.test(rest)) return null
  const body = rest.slice(0, SHIELDED_BODY_HEX).toLowerCase()
  const csum = rest.slice(SHIELDED_BODY_HEX).toLowerCase()
  if (shieldedChecksum(body) !== csum) return null
  // A valid checksum only proves the bytes are intact, not that they describe a
  // spendable address. Each rejection below is a way to pass the checksum and
  // still burn funds: `isValidShieldedAddress` gates every send.
  if (!hasSpendableKeys(body)) return null
  return body
}

const ZERO_KEY = "0".repeat(64)

/// Reject degenerate key pairs in a 128-hex body.
///
/// - all-zero box key: a low-order X25519 point, so the ephemeral Diffie-Hellman
///   shared secret collapses and the note is readable by anyone
/// - all-zero spend key: no Poseidon preimage exists, so the prover and the
///   on-chain verifier both reject it — the note can never be spent
/// - `boxPub === spendPub`: the same 32 bytes used as both an X25519 encryption
///   key and a Poseidon spend authority across two unrelated primitives
///
/// All three pass the checksum, because a checksum only detects corruption.
function hasSpendableKeys(bodyHex: string): boolean {
  const box = bodyHex.slice(0, 64)
  const spend = bodyHex.slice(64, 128)
  if (box === ZERO_KEY || spend === ZERO_KEY) return false
  if (box === spend) return false
  return true
}

export function isValidShieldedAddress(addr: string): boolean {
  return parseShieldedAddress(addr) !== null
}
