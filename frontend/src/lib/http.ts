// Small fetch wrapper. All requests send the session cookie.
import { CLIENT_ID } from '@/lib/clientId'

export class ApiError extends Error {
  status: number
  /** Present on 409 Conflict per API.md: { detail, current } */
  current?: unknown
  constructor(status: number, message: string, current?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.current = current
  }
}

// ログイン切れ（401）を知らせる先。useAuth が登録する。画面はログイン状態をページを
// 開いたときにしか確かめないので、これが無いと、ログインが切れたまま画面が出続け、
// 書き込んだときだけ "Not authenticated" が出てログイン画面へ戻れなくなる。
let unauthorizedHandler: (() => void) | null = null

export function setUnauthorizedHandler(fn: (() => void) | null): void {
  unauthorizedHandler = fn
}

/** 401 を受けたら知らせる。/api/auth/* は除く（ログイン失敗・起動時の未ログイン確認は
 *  「ログインが切れた」ではない）。 */
export function notifyIfUnauthorized(path: string, status: number): void {
  if (status === 401 && !path.startsWith('/api/auth/')) unauthorizedHandler?.()
}

type Json = Record<string, unknown> | unknown[] | undefined

async function request<T>(
  method: string,
  path: string,
  body?: Json,
): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'include',
    // X-Client-Id: リアルタイム更新で「自分の画面の変更」を見分けるため（lib/clientId）。
    headers:
      body !== undefined
        ? { 'Content-Type': 'application/json', 'X-Client-Id': CLIENT_ID }
        : { 'X-Client-Id': CLIENT_ID },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })

  if (res.status === 204) {
    return undefined as T
  }

  let payload: unknown = undefined
  const text = await res.text()
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }

  if (!res.ok) {
    notifyIfUnauthorized(path, res.status)
    const detail =
      (payload && typeof payload === 'object' && 'detail' in payload
        ? String((payload as { detail: unknown }).detail)
        : undefined) ?? `HTTP ${res.status}`
    const current =
      payload && typeof payload === 'object' && 'current' in payload
        ? (payload as { current: unknown }).current
        : undefined
    throw new ApiError(res.status, detail, current)
  }

  return payload as T
}

export const http = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: Json) => request<T>('POST', path, body),
  put: <T>(path: string, body?: Json) => request<T>('PUT', path, body),
  patch: <T>(path: string, body?: Json) => request<T>('PATCH', path, body),
  del: <T>(path: string) => request<T>('DELETE', path),
}
