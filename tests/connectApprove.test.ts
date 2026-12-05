import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

// Copy guard for #1781: the Connect screen understated what a connected site
// receives (it mentioned only the shielded address), while an approved origin
// can read the shielded address, shielded SOL balance, shielded SPL balances
// per mint, and the public Solana address with no further prompt
// (GET_SHIELDED_ADDRESS / GET_SHIELDED_BALANCE / GET_SHIELDED_TOKEN_BALANCES /
// GET_PUBLIC_ADDRESS, all gated only by isAuthorizedSender in
// src/background/index.ts). The screen must name every granted read.
const source = readFileSync(
  fileURLToPath(new URL("../src/popup/ConnectApprove.tsx", import.meta.url)),
  "utf8"
)

describe("ConnectApprove permission disclosure (#1781)", () => {
  it("lists every read a connected site gets without a further prompt", () => {
    expect(source).toContain("shielded address")
    expect(source).toContain("shielded SOL balance")
    expect(source).toContain("shielded token balances")
    expect(source).toContain("public Solana address")
    expect(source).toContain("without asking again")
  })

  it("no longer states the shielded address as the only permission", () => {
    expect(source).not.toContain(
      "will be able to\n        see your shielded address"
    )
    expect(source).not.toContain("will be able to see your shielded address")
  })
})
