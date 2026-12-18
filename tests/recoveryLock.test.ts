import { describe, expect, it } from "vitest"

import { type LockManagerLike, withRecoveryLock } from "../lib/paraloom/recoveryLock"

function exclusiveLock(): LockManagerLike {
  let held = false
  return {
    async request(_name, _options, callback) {
      if (held) return callback(null)
      held = true
      try {
        return await callback({})
      } finally {
        held = false
      }
    },
  }
}

describe("reshield recovery lock (#1779)", () => {
  it("runs only one task when two contexts overlap", async () => {
    const locks = exclusiveLock()
    let runs = 0
    const task = async () => {
      runs += 1
      await new Promise((resolve) => setTimeout(resolve, 5))
      return runs
    }
    const results = await Promise.all([
      withRecoveryLock(task, 0, locks),
      withRecoveryLock(task, 0, locks),
    ])
    expect(runs).toBe(1)
    expect(results.sort()).toEqual([0, 1])
  })

  it("returns the fallback when the lock is taken", async () => {
    const taken: LockManagerLike = {
      request: async (_name, _options, callback) => callback(null),
    }
    let ran = false
    const value = await withRecoveryLock(
      async () => {
        ran = true
        return 5
      },
      0,
      taken
    )
    expect(value).toBe(0)
    expect(ran).toBe(false)
  })

  it("still runs when the environment has no lock manager", async () => {
    let ran = false
    const value = await withRecoveryLock(
      async () => {
        ran = true
        return 5
      },
      0,
      undefined
    )
    expect(value).toBe(5)
    expect(ran).toBe(true)
  })
})
