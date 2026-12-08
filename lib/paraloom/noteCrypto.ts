// Encrypted note delivery (#196), the wallet side of paraloom-core's
// `note_crypto`. A transfer's output note is encrypted to the recipient's
// shielded address (their X25519 box public key) so only they can discover and
// spend it. NaCl `box` (X25519 + XSalsa20-Poly1305) with a fresh ephemeral
// sender key per output — byte-compatible with core's `crypto_box` (pinned by
// core's tweetnacl interop test).
//
// Wire format (matches core's canonical `EncryptedNote`, tagged since #697):
//   bundle = tag(1) || epk(32) || nonce(24) || ct   (v1 tag = 0x01;
//            ct = tag(16) || ciphertext, NaCl)
//   NotePlaintext = amount(8, LE) || blinding(32) || assetId(32)  = 72 bytes (v2)
//
// The version tag is REQUIRED: core's `/transact/submit` runs `check_relayable`
// on every ciphertext and rejects the reserved tag 0. An untagged bundle put
// `epk[0]` where the tag byte is read, so a transact was rejected whenever an
// ephemeral key happened to start with 0x00 (~0.78% per 2-output transact) and
// only succeeded on retry (paraloom-wallet#6).

// v1 envelope tag: `crypto_box` (X25519 + XSalsa20-Poly1305). The remainder is
// byte-identical to the pre-tag encoding.
const ENVELOPE_TAG_V1 = 0x01

// Fixed envelope sizes. `nacl.box` adds a 16-byte Poly1305 tag to the 72-byte
// `NotePlaintext`, so `ct` is always 88 bytes and the totals are exact.
const NOTE_PLAINTEXT_LENGTH = 72
const BOX_OVERHEAD_LENGTH = 16
const LEGACY_ENVELOPE_LENGTH = 32 + 24 + NOTE_PLAINTEXT_LENGTH + BOX_OVERHEAD_LENGTH
const V1_ENVELOPE_LENGTH = 1 + LEGACY_ENVELOPE_LENGTH

import { randomBytes } from "@noble/hashes/utils"
import * as nacl from "tweetnacl"

// Spend-key note plaintext (#293): the recipient recomputes the commitment with
// their OWN spend key, so the plaintext only needs the value, blinding and asset
// — no recipient field.
export interface NotePlaintext {
  amount: bigint
  blindingHex: string
  assetIdHex: string
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith("0x") ? hex.slice(2) : hex
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
}

function encodePlaintext(note: NotePlaintext): Uint8Array {
  const pt = new Uint8Array(72)
  new DataView(pt.buffer).setBigUint64(0, note.amount, true) // amount, little-endian
  pt.set(hexToBytes(note.blindingHex), 8)
  pt.set(hexToBytes(note.assetIdHex), 40)
  return pt
}

/**
 * Encrypt `note` to `recipientBoxPubHex` (a 32-byte X25519 public key, i.e. the
 * recipient's shielded address bytes) under a fresh ephemeral key. Returns the
 * hex bundle to carry in the transfer's `ciphertexts`.
 */
export function encryptNote(recipientBoxPubHex: string, note: NotePlaintext): string {
  const recipientPub = hexToBytes(recipientBoxPubHex)
  const ephemeral = nacl.box.keyPair()
  const nonce = randomBytes(nacl.box.nonceLength) // 24
  const ct = nacl.box(encodePlaintext(note), nonce, recipientPub, ephemeral.secretKey)

  const bundle = new Uint8Array(1 + 32 + 24 + ct.length)
  bundle[0] = ENVELOPE_TAG_V1
  bundle.set(ephemeral.publicKey, 1)
  bundle.set(nonce, 33)
  bundle.set(ct, 57)
  return bytesToHex(bundle)
}

/**
 * Try to decrypt a delivered ciphertext bundle with the wallet's box secret.
 * Returns the note on success, `null` otherwise (trial-decrypt: callers scan
 * every delivered note and silently skip the ones not for them).
 */
export function tryDecryptNote(boxSecretKey: Uint8Array, bundleHex: string): NotePlaintext | null {
  const bundle = hexToBytes(bundleHex)

  // Both envelopes carry a 72-byte plaintext, and `nacl.box` always adds a
  // 16-byte Poly1305 tag, so `ct` is 88 bytes and the total length is fixed:
  //
  //   tagged:  1 (tag) + 32 (epk) + 24 (nonce) + 88 (ct) = 145
  //   legacy:                32 (epk) + 24 (nonce) + 88 (ct) = 144
  //
  // Anything else cannot decrypt to a note. Checking the length exactly rather
  // than as a lower bound is what keeps the ambiguous case cheap: a v1 bundle
  // whose epk starts with 0x01 is only tried at offset 1, so we no longer run a
  // full X25519 scalar multiplication on shifted bytes that can never open
  // (the shifted `ct` would be 89 bytes and could only yield a 73-byte
  // plaintext, which fails the `pt.length === 72` check anyway).
  const candidates: number[] = []
  if (bundle.length === V1_ENVELOPE_LENGTH && bundle[0] === ENVELOPE_TAG_V1) {
    candidates.push(1)
  }
  if (bundle.length === LEGACY_ENVELOPE_LENGTH) {
    // A 145-byte bundle whose tag byte is not 0x01 is malformed: the lengths
    // cannot match the untagged layout, so do not fall through to it.
    candidates.push(0)
  } else if (bundle.length === V1_ENVELOPE_LENGTH && bundle[0] !== ENVELOPE_TAG_V1) {
    // Length says v1 but the tag does not. Core's `check_relayable` reserves
    // tag 0x00 and hands 0x01 to the v1 parser, so this is not a bundle this
    // wallet produced; refuse rather than guess at a shifted parse.
    return null
  }

  for (const off of candidates) {
    const epk = bundle.slice(off, off + 32)
    const nonce = bundle.slice(off + 32, off + 56)
    const ct = bundle.slice(off + 56)
    const pt = nacl.box.open(ct, nonce, epk, boxSecretKey)
    if (pt && pt.length === 72) {
      return {
        amount: new DataView(pt.buffer, pt.byteOffset, 72).getBigUint64(0, true),
        blindingHex: bytesToHex(pt.slice(8, 40)),
        assetIdHex: bytesToHex(pt.slice(40, 72))
      }
    }
  }
  return null
}
