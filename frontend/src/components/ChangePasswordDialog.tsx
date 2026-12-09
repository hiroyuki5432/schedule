import { useState } from 'react'
import * as api from '@/api/client'
import { Modal } from '@/components/ui/Modal'
import { Input } from '@/components/ui/Input'
import { Button } from '@/components/ui/Button'
import { ApiError } from '@/lib/http'
import { toast } from '@/lib/toast'

const MIN_LEN = 8

/** 自分のパスワードを変える（サイドバーの鍵ボタン）。 */
export function ChangePasswordDialog({ onClose }: { onClose: () => void }) {
  const [cur, setCur] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    if (next.length < MIN_LEN) return setErr(`新しいパスワードは${MIN_LEN}文字以上にしてください`)
    if (next !== again) return setErr('新しいパスワード（確認）が一致しません')
    setBusy(true)
    setErr(null)
    try {
      await api.changePassword(cur, next)
      toast.show('パスワードを変更しました', 'success', 3000)
      onClose()
    } catch (e2) {
      setErr(e2 instanceof ApiError ? e2.message : 'パスワードを変更できませんでした')
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="パスワードの変更" onClose={onClose} widthClass="w-[340px]">
      <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3">
        <label className="text-[12px] text-[var(--ink2)]">
          今のパスワード
          <Input type="password" autoFocus autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
        </label>
        <label className="text-[12px] text-[var(--ink2)]">
          新しいパスワード（{MIN_LEN}文字以上）
          <Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} />
        </label>
        <label className="text-[12px] text-[var(--ink2)]">
          新しいパスワード（確認）
          <Input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} />
        </label>
        {err && <div className="text-[12px] text-[#A8442B]">{err}</div>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={onClose}>
            キャンセル
          </Button>
          <Button type="submit" disabled={busy || !cur || !next || !again}>
            変更する
          </Button>
        </div>
      </form>
    </Modal>
  )
}
