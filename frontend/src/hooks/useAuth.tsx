import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'
import type { ReactNode } from 'react'
import * as api from '@/api/client'
import { ApiError, setUnauthorizedHandler } from '@/lib/http'
import type { User } from '@/types/api'

interface AuthState {
  user: User | null
  loading: boolean
  /** 使っている途中でログインが切れてログイン画面へ戻されたとき true。 */
  sessionExpired: boolean
  login: (email: string, password: string) => Promise<void>
  logout: () => Promise<void>
}

const AuthContext = createContext<AuthState | null>(null)

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [loading, setLoading] = useState(true)
  const [sessionExpired, setSessionExpired] = useState(false)

  // 使っている途中でログインが切れたら（どの API でも 401）、ログイン画面へ戻す。
  useEffect(() => {
    setUnauthorizedHandler(() => {
      setUser((u) => {
        if (u) setSessionExpired(true)
        return null
      })
    })
    return () => setUnauthorizedHandler(null)
  }, [])

  // On app load: GET /api/auth/me — 401 simply means "not logged in".
  useEffect(() => {
    let active = true
    api
      .me()
      .then((r) => {
        if (active) setUser(r.user)
      })
      .catch((e) => {
        if (e instanceof ApiError && e.status === 401) {
          if (active) setUser(null)
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  const login = useCallback(async (email: string, password: string) => {
    const r = await api.login(email, password)
    setSessionExpired(false)
    setUser(r.user)
  }, [])

  const logout = useCallback(async () => {
    try {
      await api.logout()
    } finally {
      setUser(null)
    }
  }, [])

  const value = useMemo(
    () => ({ user, loading, sessionExpired, login, logout }),
    [user, loading, sessionExpired, login, logout],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth must be used within AuthProvider')
  return ctx
}
