// Pending dApp connection approval persisted in `chrome.storage.session` so it
// survives MV3 service-worker eviction, bounded by an explicit `expiresAt`
// timestamp so stale requests can never linger after a worker restart (#305).

export interface PendingConnectionRecord {
  id: number
  origin: string
  expiresAt: number
}

export const PENDING_CONN_KEY = "pendingConn"

function isRecord(value: unknown): value is PendingConnectionRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false
  }
  const r = value as Partial<PendingConnectionRecord>
  return (
    typeof r.id === "number" &&
    typeof r.origin === "string" &&
    r.origin.length > 0 &&
    typeof r.expiresAt === "number" &&
    Number.isFinite(r.expiresAt)
  )
}

export async function savePendingConnection(
  id: number,
  origin: string,
  timeoutMs: number,
  now = Date.now()
): Promise<PendingConnectionRecord> {
  const record: PendingConnectionRecord = {
    id,
    origin,
    expiresAt: now + timeoutMs
  }
  await chrome.storage.session.set({ [PENDING_CONN_KEY]: record })
  return record
}

export async function clearPendingConnection(): Promise<void> {
  await chrome.storage.session.remove(PENDING_CONN_KEY)
}

/**
 * Returns the persisted pending connection iff it exists and has not expired.
 * If missing, malformed (e.g. legacy entry with no `expiresAt`), or expired,
 * removes it from session storage and returns `null`.
 */
export async function getValidPendingConnection(
  now = Date.now()
): Promise<PendingConnectionRecord | null> {
  const stored = await chrome.storage.session.get(PENDING_CONN_KEY)
  const raw = stored[PENDING_CONN_KEY]
  if (raw === undefined) return null
  if (!isRecord(raw) || now >= raw.expiresAt) {
    await clearPendingConnection().catch(() => {})
    return null
  }
  return raw
}

export type ConsumeApprovalResult =
  | { ok: true; record: PendingConnectionRecord }
  | { ok: false; reason: "missing" | "expired" | "mismatch" }

/**
 * Validates and atomically clears a persisted pending connection for approval.
 * Fails closed when no pending request exists, when it has expired, or when the
 * supplied id does not match.
 */
export async function consumePendingConnection(
  id: number,
  now = Date.now()
): Promise<ConsumeApprovalResult> {
  const stored = await chrome.storage.session.get(PENDING_CONN_KEY)
  const raw = stored[PENDING_CONN_KEY]
  if (raw === undefined) {
    return { ok: false, reason: "missing" }
  }
  if (!isRecord(raw) || now >= raw.expiresAt) {
    await clearPendingConnection().catch(() => {})
    return { ok: false, reason: "expired" }
  }
  if (raw.id !== id) {
    return { ok: false, reason: "mismatch" }
  }
  await clearPendingConnection().catch(() => {})
  return { ok: true, record: raw }
}
