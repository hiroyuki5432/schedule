// 「AI に相談」— 右から出るパネル。AI は読むだけで、データは変えない。
// 途中経過は、実行中のあいだ履歴を読み直して出す（backend が2プロセスでも同じに見える）。
import { useEffect, useRef, useState } from 'react'
import { useLocation } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { askAssist, getAssistJobs, stopAssistJob } from '@/api/client'
import { useSheets } from '@/hooks/useSheets'
import { Button } from '@/components/ui/Button'
import { XIcon } from '@/components/ui/icons'

const KEY = ['assist', 'jobs']

// crypto.randomUUID は社内の http://<IP> では使えない（lib/clientId と同じ理由）。
const newConversation = () => `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

const EXAMPLES = [
  '今月、予定が標準稼働時間を超えそうな人は誰ですか',
  '予定日を過ぎても達成していないマイルストンを教えてください',
  '先月の日報で時間が多かったタスクを教えてください',
]

export function AssistPanel({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient()
  const location = useLocation()
  const sheets = useSheets()
  const [text, setText] = useState('')
  const [fresh, setFresh] = useState<string | null>(null) // 「新しい相談」を押したあと
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  const bottom = useRef<HTMLDivElement>(null)

  const jobsQ = useQuery({
    queryKey: KEY,
    queryFn: getAssistJobs,
    refetchInterval: (q) => (q.state.data?.some((j) => j.status === 'running') ? 1000 : false),
  })
  const all = jobsQ.data ?? []
  const jobs = fresh ? all.filter((j) => j.conversation === fresh) : all
  const running = jobs.find((j) => j.status === 'running')

  const last = jobs[jobs.length - 1]
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [jobs.length, last?.answer, last?.status])

  const send = async () => {
    const question = text.trim()
    if (!question || running || sending) return
    const sheetId = location.pathname.match(/^\/sheets\/([^/]+)/)?.[1]
    const sheet = sheets.data?.find((s) => String(s.id) === sheetId)
    setSending(true)
    setError('')
    try {
      await askAssist({
        question,
        conversation: fresh ?? last?.conversation ?? newConversation(),
        page: { path: location.pathname, title: sheet ? `シート「${sheet.name}」` : '' },
      })
      setText('')
      await qc.invalidateQueries({ queryKey: KEY })
    } catch (e) {
      setError(e instanceof Error ? e.message : '送れませんでした')
    } finally {
      setSending(false)
    }
  }

  const stop = async (id: number) => {
    await stopAssistJob(id)
    await qc.invalidateQueries({ queryKey: KEY })
  }

  return (
    <div
      role="dialog"
      aria-label="AI に相談"
      className="fixed inset-y-0 right-0 z-40 flex w-[420px] max-w-full flex-col border-l border-[var(--line)] bg-[var(--surface)] shadow-xl"
    >
      <div className="flex items-center gap-2 border-b border-[var(--line)] px-4 py-3">
        <span className="text-[14px] font-semibold text-[var(--ink)]">AI に相談</span>
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          disabled={!!running}
          onClick={() => setFresh(newConversation())}
        >
          新しい相談
        </Button>
        <button
          onClick={onClose}
          aria-label="閉じる"
          className="rounded-md p-1 text-[var(--ink2)] hover:bg-[var(--line2)]"
        >
          <XIcon className="h-[18px] w-[18px]" />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3 text-[13px] text-[var(--ink)]">
        {jobs.length === 0 && (
          <div className="space-y-2">
            <p className="text-[var(--ink2)]">データを読んで答えます。内容は変更しません。</p>
            {EXAMPLES.map((q) => (
              <button
                key={q}
                onClick={() => setText(q)}
                className="block w-full rounded-[9px] border border-[var(--line)] px-3 py-2 text-left text-[12.5px] text-[var(--ink2)] hover:bg-[var(--line2)]"
              >
                {q}
              </button>
            ))}
          </div>
        )}
        {jobs.map((j) => (
          <div key={j.id} className="space-y-2">
            <div className="ml-8 whitespace-pre-wrap break-words rounded-[11px] bg-[var(--line2)] px-3 py-2">
              {j.question}
            </div>
            {j.answer && (
              <div
                className={
                  j.answer.startsWith('⏳ ')
                    ? 'text-[var(--ink3)]'
                    : 'whitespace-pre-wrap break-words leading-relaxed'
                }
              >
                {j.answer}
              </div>
            )}
            {j.status === 'running' && (
              <div className="flex items-center gap-2 text-[var(--ink3)]">
                {!j.answer && <span>調べています…</span>}
                <Button variant="outline" size="sm" onClick={() => void stop(j.id)}>
                  停止
                </Button>
              </div>
            )}
            {j.status === 'stopped' && <div className="text-[var(--ink3)]">停止しました</div>}
            {j.status === 'error' && <div className="text-red-700">{j.error}</div>}
          </div>
        ))}
        <div ref={bottom} />
      </div>

      <div className="border-t border-[var(--line)] px-4 py-3">
        {error && <div className="mb-2 text-[12px] text-red-700">{error}</div>}
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // 日本語の変換確定の Enter では送らない。
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void send()
            }
          }}
          rows={3}
          maxLength={2000}
          placeholder="質問を入力（Enter で送る／Shift+Enter で改行）"
          className="w-full resize-none rounded-[9px] border border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-[13px] text-[var(--ink)] focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--green-l)]"
        />
        <div className="mt-1 flex items-start gap-2">
          <p className="text-[11px] leading-snug text-[var(--ink3)]">
            質問と、AI が読んだ業務データは外部の AI サービスへ送られます。
          </p>
          <Button
            size="sm"
            className="ml-auto shrink-0"
            disabled={!text.trim() || !!running || sending}
            onClick={() => void send()}
          >
            送る
          </Button>
        </div>
      </div>
    </div>
  )
}
