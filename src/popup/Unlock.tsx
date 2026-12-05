import { useEffect, useState } from "react"
import {
  decryptWallet,
  decryptSeedPhrase,
  deriveKeypairFromSeed,
  encryptWallet,
  KDF_VERSION_SCRYPT
} from "~lib/crypto/keyManagement"
import {
  getStoredWallet,
  migrateWalletToScrypt,
  setLockState
} from "~lib/storage/secure"
import {
  clearUnlockLockout,
  getUnlockLockout,
  setUnlockLockout
} from "~lib/storage/unlockLockout"
import { saveSession } from "~lib/storage/session"
import { useWalletStore } from "~lib/store/walletStore"
import type { Account } from "~lib/store/walletStore"
import logoImg from "data-base64:~/../assets/icon.png"

const MAX_ATTEMPTS = 5
const LOCKOUT_SECONDS = 30

interface UnlockProps {
  onUnlock: () => void
}

export function Unlock({ onUnlock }: UnlockProps) {
  const [password, setPassword] = useState("")
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(false)
  const [attempts, setAttempts] = useState(0)
  const [lockedUntil, setLockedUntil] = useState(0)
  // Ticking clock while locked out: the remaining-seconds display and the
  // re-enable both need a re-render when the deadline passes, and the old
  // `setTimeout` that did this died with the popup on close.
  const [now, setNow] = useState(() => Date.now())
  const { unlock, setSeedPhrase, addAccount } = useWalletStore()

  // Restore the persisted brute-force state: reopening the popup remounts
  // this component, so without this the counter and lockout reset to zero.
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      const persisted = await getUnlockLockout()
      if (cancelled) return
      if (persisted.lockedUntil > Date.now()) {
        setAttempts(persisted.attempts)
        setLockedUntil(persisted.lockedUntil)
        setError(
          `Too many attempts. Try again in ${Math.ceil((persisted.lockedUntil - Date.now()) / 1000)}s`
        )
      } else if (persisted.attempts > 0 || persisted.lockedUntil > 0) {
        // Expired lockout (or stale counter): start clean.
        await clearUnlockLockout()
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const isLockedOut = now < lockedUntil
  const remainingSeconds = isLockedOut
    ? Math.ceil((lockedUntil - now) / 1000)
    : 0

  // Tick once a second only while locked out so the countdown and the
  // unlock button update when the deadline passes without a remount.
  useEffect(() => {
    if (!isLockedOut) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [isLockedOut])

  async function handleUnlock() {
    if (isLockedOut) return
    setError("")
    setLoading(true)

    try {
      const stored = await getStoredWallet()
      if (!stored) {
        setError("No wallet found")
        setLoading(false)
        return
      }

      // Vaults written before the scrypt migration have no kdfVersion and
      // must be decrypted with the legacy SHA-256 KDF.
      const isLegacy = (stored.kdfVersion ?? 0) < KDF_VERSION_SCRYPT
      const wallet = await decryptWallet(stored.encryptedData, password, isLegacy)

      let seedPhrase: string | undefined
      if (stored.encryptedSeedPhrase) {
        try {
          seedPhrase = decryptSeedPhrase(stored.encryptedSeedPhrase, password, isLegacy)
        } catch {}
      }

      // Transparently upgrade legacy vaults to scrypt now that the password
      // is confirmed correct. Best-effort: a failure here doesn't block unlock.
      if (isLegacy) {
        try {
          const upgraded = encryptWallet(wallet, password)
          await migrateWalletToScrypt(upgraded, seedPhrase, password)
        } catch {}
      }

      if (stored.accounts && stored.accounts.length > 0 && seedPhrase) {
        for (const storedAccount of stored.accounts) {
          const keypair = await deriveKeypairFromSeed(seedPhrase, storedAccount.index)
          const account: Account = {
            index: storedAccount.index,
            name: storedAccount.name,
            keypair,
            balance: BigInt(storedAccount.balance)
          }
          addAccount(account)
        }
      }

      unlock(wallet, seedPhrase)
      await setLockState(false)
      // A correct password clears the persisted brute-force state, so a
      // lockout never survives a successful unlock.
      await clearUnlockLockout()
      setAttempts(0)
      setLockedUntil(0)

      // Persist the decrypted session in memory-only storage so reopening the
      // popup doesn't force a re-unlock (the idle auto-lock timer still applies).
      const st = useWalletStore.getState()
      await saveSession({
        wallet,
        accounts: st.accounts,
        currentAccountIndex: st.currentAccountIndex,
        seedPhrase: seedPhrase ?? st.seedPhrase
      })

      chrome.runtime.sendMessage({ type: "ACTIVITY" })
      onUnlock()
    } catch {
      const newAttempts = attempts + 1

      if (newAttempts >= MAX_ATTEMPTS) {
        // Persist the lockout: the counter lives in chrome.storage.local now,
        // so closing and reopening the popup can no longer reset it, and no
        // popup-lifetime setTimeout is needed to clear it — the deadline is
        // checked against Date.now() on every render and every mount.
        const deadline = Date.now() + LOCKOUT_SECONDS * 1000
        await setUnlockLockout({ attempts: 0, lockedUntil: deadline })
        setLockedUntil(deadline)
        setError(`Too many attempts. Try again in ${LOCKOUT_SECONDS}s`)
        setAttempts(0)
      } else {
        await setUnlockLockout({ attempts: newAttempts, lockedUntil: 0 })
        setAttempts(newAttempts)
        setError(`Invalid password (${MAX_ATTEMPTS - newAttempts} attempts remaining)`)
      }

      setPassword("")
      setLoading(false)
    }
  }

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === "Enter") {
      handleUnlock()
    }
  }

  return (
    <div className="unlock-layout">
      <div className="unlock-hero">
        <img src={logoImg} alt="paraloom" className="unlock-logo" />
        <div className="unlock-brand">
          <span className="unlock-wordmark">paraloom</span>
          <span className="unlock-greeting">Welcome back</span>
        </div>
      </div>

      <div className="unlock-form">
        <div className="unlock-input-group">
          <label className="unlock-label">Enter your password</label>
          <input
            type="password"
            className={`input unlock-input ${error ? 'input-error shake' : ''}`}
            placeholder="••••••••"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value)
              if (error) setError("")
            }}
            onKeyDown={handleKeyDown}
            autoFocus
            disabled={isLockedOut}
          />
          {error && <div className="unlock-attempts">{error}</div>}
        </div>

        <button className="button" onClick={handleUnlock} disabled={loading || isLockedOut || !password}>
          {loading ? (
            <><span className="spinner" /> Unlocking...</>
          ) : isLockedOut ? (
            `Locked (${remainingSeconds}s)`
          ) : (
            "Unlock"
          )}
        </button>
      </div>

      <div className="unlock-footer">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        </svg>
        <span>Your wallet is encrypted locally</span>
      </div>
    </div>
  )
}
