// paraloom-core#1831: note amounts above 2^53 base units were rounded by
// `Number(amount)` on the way into the prover and the transact ingress, so
// the prover committed to an amount that is not the on-chain leaf and the
// note could never be spent via the wallet. These pin the exact decimal
// digits in the serialized text — parsing the JSON back in JS would round
// again, so assertions are on the raw string the Rust side receives.

import {
  i64Json,
  serializeTransactIngressBody,
  serializeTransactInputs,
  serializeTransactOutputs,
  u64Json
} from "~lib/paraloom/exactJson"
import { describe, expect, it } from "vitest"

// 2^53 + 1: the smallest integer a JS number cannot represent.
const ABOVE_2_53 = 9007199254740993n

describe("exact amount serialization", () => {
  it("writes input amounts above 2^53 digit-for-digit", () => {
    const json = serializeTransactInputs([
      {
        amount: ABOVE_2_53,
        privkeyHex: "aa".repeat(32),
        blindingHex: "bb".repeat(32),
        leafIndex: 7,
        pathHex: ["cc".repeat(32)]
      },
      {
        amount: 0n,
        privkeyHex: "dd".repeat(32),
        blindingHex: "ee".repeat(32),
        leafIndex: 0,
        pathHex: []
      }
    ])
    expect(json).toContain('"amount":9007199254740993')
    expect(json).not.toContain("9007199254740992")
    expect(json).toContain('"amount":0')
    // Everything else still parses as ordinary JSON.
    const parsed = JSON.parse(json)
    expect(parsed[0].leaf_index).toBe(7)
    expect(parsed[0].path_hex).toEqual(["cc".repeat(32)])
  })

  it("writes output amounts above 2^53 digit-for-digit", () => {
    const json = serializeTransactOutputs([
      { amount: ABOVE_2_53, pubkeyHex: "aa".repeat(32), blindingHex: "bb".repeat(32) }
    ])
    expect(json).toContain('"amount":9007199254740993')
    expect(json).not.toContain("9007199254740992")
  })

  it("writes a full-withdrawal ext_amount above 2^53 digit-for-digit", () => {
    const json = serializeTransactIngressBody({
      recipientHex: "aa".repeat(32),
      nullifiers: ["11".repeat(32), "22".repeat(32)],
      outputCommitments: ["33".repeat(32), "44".repeat(32)],
      rootHex: "55".repeat(32),
      extAmount: -ABOVE_2_53,
      proof: "66".repeat(32),
      ciphertexts: ["77", "88"],
      mintHex: "99".repeat(32)
    })
    expect(json).toContain('"ext_amount":-9007199254740993')
    expect(json).not.toContain("-9007199254740992")
    const parsed = JSON.parse(json)
    expect(parsed.mint).toBe("99".repeat(32))
    expect(parsed.ciphertexts).toEqual(["77", "88"])
  })

  it("omits mint for a native spend, as before", () => {
    const json = serializeTransactIngressBody({
      recipientHex: "aa".repeat(32),
      nullifiers: [],
      outputCommitments: [],
      rootHex: "55".repeat(32),
      extAmount: 0n,
      proof: "66",
      ciphertexts: ["77", "88"]
    })
    expect(JSON.parse(json)).not.toHaveProperty("mint")
    expect(json).toContain('"ext_amount":0')
  })

  it("accepts the full u64 / i64 ranges the Rust side parses", () => {
    expect(u64Json((1n << 64n) - 1n)).toBe("18446744073709551615")
    expect(i64Json(-(1n << 63n))).toBe("-9223372036854775808")
    expect(i64Json((1n << 63n) - 1n)).toBe("9223372036854775807")
  })

  it("rejects amounts the Rust side cannot parse, instead of rounding", () => {
    expect(() => u64Json(-1n)).toThrow(/outside the u64 range/)
    expect(() => u64Json(1n << 64n)).toThrow(/outside the u64 range/)
    expect(() => i64Json(1n << 63n)).toThrow(/outside the i64 range/)
    expect(() => i64Json(-(1n << 63n) - 1n)).toThrow(/outside the i64 range/)
  })
})
