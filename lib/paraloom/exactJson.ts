// Exact-integer JSON for the v3 transact boundaries (paraloom-core#1831).
//
// Note amounts are stored as `bigint`, but they used to reach the prover and
// the transact ingress via `Number(amount)` + `JSON.stringify`. A JS number
// is an IEEE-754 double, exact only up to 2^53, so a shielded SPL note above
// that (an ordinary holding for a 9-decimal mint) was silently rounded
// before proving: the prover computed a commitment for the rounded amount,
// which is not the leaf in the on-chain tree, and every spend failed
// deterministically.
//
// The receivers parse these fields as Rust integers (`u64` in
// prover-wasm's TransactInputNote/TransactOutputNote, `i64` for the
// ingress `ext_amount`) from JSON number text, and serde reads that text
// exactly. So the fix needs no protocol change: write the bigint's decimal
// digits as the raw JSON number instead of routing them through `Number`.
// Every other value still goes through `JSON.stringify`, so string escaping
// is unchanged.

const U64_MAX = (1n << 64n) - 1n
const I64_MIN = -(1n << 63n)
const I64_MAX = (1n << 63n) - 1n

/** Decimal JSON-number text for a `u64` amount; throws outside that range. */
export function u64Json(amount: bigint): string {
  if (amount < 0n || amount > U64_MAX) {
    throw new Error(`amount ${amount} is outside the u64 range`)
  }
  return amount.toString()
}

/** Decimal JSON-number text for an `i64` amount; throws outside that range. */
export function i64Json(amount: bigint): string {
  if (amount < I64_MIN || amount > I64_MAX) {
    throw new Error(`amount ${amount} is outside the i64 range`)
  }
  return amount.toString()
}

export interface TransactInputJsonNote {
  amount: bigint
  privkeyHex: string
  blindingHex: string
  leafIndex: number
  pathHex: string[]
}

export interface TransactOutputJsonNote {
  amount: bigint
  pubkeyHex: string
  blindingHex: string
}

/** `inputs_json` for prover-wasm `prove_transact`, amounts exact. */
export function serializeTransactInputs(inputs: readonly TransactInputJsonNote[]): string {
  const notes = inputs.map(
    (i) =>
      `{"amount":${u64Json(i.amount)},"privkey_hex":${JSON.stringify(i.privkeyHex)},"blinding_hex":${JSON.stringify(i.blindingHex)},"leaf_index":${JSON.stringify(i.leafIndex)},"path_hex":${JSON.stringify(i.pathHex)}}`
  )
  return `[${notes.join(",")}]`
}

/** `outputs_json` for prover-wasm `prove_transact`, amounts exact. */
export function serializeTransactOutputs(outputs: readonly TransactOutputJsonNote[]): string {
  const notes = outputs.map(
    (o) =>
      `{"amount":${u64Json(o.amount)},"pubkey_hex":${JSON.stringify(o.pubkeyHex)},"blinding_hex":${JSON.stringify(o.blindingHex)}}`
  )
  return `[${notes.join(",")}]`
}

export interface TransactIngressBody {
  recipientHex: string
  nullifiers: unknown
  outputCommitments: unknown
  rootHex: string
  extAmount: bigint
  proof: unknown
  ciphertexts: readonly [string, string]
  mintHex?: string
}

/** Transact-ingress request body, `ext_amount` exact. */
export function serializeTransactIngressBody(body: TransactIngressBody): string {
  const fields = [
    `"recipient":${JSON.stringify(body.recipientHex)}`,
    `"nullifiers":${JSON.stringify(body.nullifiers)}`,
    `"output_commitments":${JSON.stringify(body.outputCommitments)}`,
    `"root":${JSON.stringify(body.rootHex)}`,
    `"ext_amount":${i64Json(body.extAmount)}`,
    `"proof":${JSON.stringify(body.proof)}`,
    `"ciphertexts":${JSON.stringify(body.ciphertexts)}`
  ]
  if (body.mintHex) fields.push(`"mint":${JSON.stringify(body.mintHex)}`)
  return `{${fields.join(",")}}`
}
