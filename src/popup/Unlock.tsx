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
  loadUnlockLockout,
  saveUnlockLockout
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
  const [hydrated, setHydrated] = useState(false)
  const { unlock, setSeedPhrase, addAccount } = useWalletStore()

  const isLockedOut = Date.now() < lockedUntil
  const remainingSeconds = isLockedOut
    ? Math.ceil((lockedUntil - Date.now()) / 1000)
    : 0

  // #1783: restore the persisted failed-attempt state on mount so the
  // lockout survives popup reopen. The deadline is absolute, so a
  // lockout started before the last close is still in effect here.
  useEffect(() => {
    let cancelled = false
    void loadUnlockLockout().then((state) => {
      if (cancelled) return
      setAttempts(state.attempts)
      setLockedUntil(state.lockedUntil)
      if (state.lockedUntil > Date.now()) {
        setError(`Too many attempts. Try again in ${Math.ceil((state.lockedUntil - Date.now()) / 1000)}s`)
      }
      setHydrated(true)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // Clear the lockout error message once the persisted deadline passes,
  // without the counter reset that used to live in a popup-bound
  // setTimeout.
  useEffect(() => {
    if (!hydrated || lockedUntil === 0 || Date.now() >= lockedUntil) return
    const timer = setTimeout(() => {
      setLockedUntil(0)
      setError("")
      void saveUnlockLockout({ attempts: 0, lockedUntil: 0 })
    }, lockedUntil - Date.now())
    return () => clearTimeout(timer)
  }, [hydrated, lockedUntil])

  async function handleUnlock() {
    if (isLockedOut || !hydrated) return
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
      setAttempts(0)
      // A successful unlock resets the persisted counter (#1783).
      void saveUnlockLockout({ attempts: 0, lockedUntil: 0 })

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
      // #1783: count against the persisted state, not the in-memory
      // counter, so reopening the popup cannot reset the lockout.
      const persisted = await loadUnlockLockout()
      const base = Date.now() < persisted.lockedUntil ? 0 : persisted.attempts
      const newAttempts = base + 1

      if (newAttempts >= MAX_ATTEMPTS) {
        const until = Date.now() + LOCKOUT_SECONDS * 1000
        setLockedUntil(until)
        setError(`Too many attempts. Try again in ${LOCKOUT_SECONDS}s`)
        setAttempts(0)
        await saveUnlockLockout({ attempts: 0, lockedUntil: until })
      } else {
        setAttempts(newAttempts)
        setError(`Invalid password (${MAX_ATTEMPTS - newAttempts} attempts remaining)`)
        await saveUnlockLockout({ attempts: newAttempts, lockedUntil: 0 })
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
