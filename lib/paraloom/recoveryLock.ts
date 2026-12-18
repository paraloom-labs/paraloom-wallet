// One re-shield recovery at a time across the popup and the MV3 worker.
// Web Locks is shared by every context of the same extension origin, so two
// overlapping runs cannot both read the same fresh-address balance (#1779).

export const RECOVERY_LOCK = "paraloom-reshield-recovery"

export interface LockManagerLike {
  request<T>(
    name: string,
    options: { ifAvailable: boolean },
    callback: (lock: unknown) => Promise<T>
  ): Promise<T>
}

function defaultLocks(): LockManagerLike | undefined {
  if (typeof navigator === "undefined") return undefined
  return (navigator as unknown as { locks?: LockManagerLike }).locks
}

/** Run `task` only if no other context holds the lock; otherwise return `fallback`. */
export async function withRecoveryLock<T>(
  task: () => Promise<T>,
  fallback: T,
  locks?: LockManagerLike
): Promise<T> {
  const manager = locks ?? defaultLocks()
  if (!manager) return task()
  return manager.request(RECOVERY_LOCK, { ifAvailable: true }, async (lock) =>
    lock ? task() : fallback
  )
}
