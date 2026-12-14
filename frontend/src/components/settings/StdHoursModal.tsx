// 標準稼働時間の設定: 年度ごとの式と、月度ごとの稼働日。計算はサーバに任せる
// （式の読み方を2か所に持たない）。
import { useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as api from '@/api/client'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Select } from '@/components/ui/Select'
import { ApiError } from '@/lib/http'
import { toast } from '@/lib/toast'
import { formatPlanHours } from '@/lib/monthlyPlan'
import type { StdHoursSave, StdHoursTable } from '@/types/monthlyPlan'

interface Props {
  /** 最初に開く年度（表示中の月度の年度）。 */
  fiscalYear: number
  onClose: () => void
}

export function StdHoursModal({ fiscalYear, onClose }: Props) {
  const [year, setYear] = useState(fiscalYear)
  const saved = useQuery({
    queryKey: ['monthly-plan-std', year],
    queryFn: () => api.getStdHours(year),
    // 入力中に下の値で書き戻されないように、開いている間は読み直さない。
    refetchOnWindowFocus: false,
    gcTime: 0,
  })
  return (
    <Modal title="標準稼働時間" onClose={onClose} widthClass="w-[420px]">
      {saved.isError && <div className="text-[13px] text-[var(--ink3)]">読み込めませんでした。</div>}
      {saved.data?.fiscal_year === year && (
        <Form
          key={year}
          saved={saved.data}
          fallbackYear={fiscalYear}
          onYear={setYear}
          onClose={onClose}
        />
      )}
    </Modal>
  )
}

function Form({
  saved,
  fallbackYear,
  onYear,
  onClose,
}: {
  saved: StdHoursTable
  fallbackYear: number
  onYear: (y: number) => void
  onClose: () => void
}) {
  const qc = useQueryClient()
  const [start, setStart] = useState(saved.fiscal_start_month)
  const [formula, setFormula] = useState(saved.formula)
  // 月度 → 入力中の文字。空欄は「未入力」。
  const [days, setDays] = useState<Record<string, string>>(() =>
    Object.fromEntries(saved.months.map((m) => [m.period, m.days === null ? '' : String(m.days)])),
  )

  const payload: StdHoursSave = {
    fiscal_start_month: start,
    fiscal_year: saved.fiscal_year,
    formula,
    days: Object.fromEntries(
      Object.entries(days).map(([p, v]) => [p, v.trim() === '' ? null : Number(v)]),
    ),
  }
  const invalid = Object.values(days).some(
    (v) => v.trim() !== '' && !(Number(v) >= 0 && Number(v) <= 31),
  )
  const preview = useQuery({
    queryKey: ['monthly-plan-std-preview', payload],
    queryFn: () => api.previewStdHours(payload),
    enabled: !invalid,
    placeholderData: keepPreviousData,
    gcTime: 0,
  })
  const months = preview.data?.months ?? saved.months

  const save = useMutation({
    mutationFn: () => api.saveStdHours(payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['monthly-plan'] })
      toast.show('標準稼働時間を保存しました', 'success', 2000)
      onClose()
    },
    onError: (e) => toast.show(e instanceof ApiError ? e.message : '保存できませんでした。', 'error'),
  })

  const fillFromCalendar = () =>
    setDays((d) =>
      Object.fromEntries(
        months.map((m) => [m.period, (d[m.period] ?? '').trim() || String(m.calendar_days)]),
      ),
    )

  const years = [-2, -1, 0, 1, 2].map((i) => fallbackYear + i)

  return (
    <>
      <div className="space-y-2.5">
        <div className="flex gap-4">
          <label className="flex items-center gap-2 text-[13px]">
            <span className="shrink-0 text-[var(--ink2)]">年度</span>
            <Select value={String(saved.fiscal_year)} onChange={(e) => onYear(Number(e.target.value))}>
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}年度
                </option>
              ))}
            </Select>
          </label>
          <label className="flex items-center gap-2 text-[13px]">
            <span className="shrink-0 text-[var(--ink2)]">年度の始まり</span>
            <Select value={String(start)} onChange={(e) => setStart(Number(e.target.value))}>
              {Array.from({ length: 12 }, (_, i) => i + 1).map((m) => (
                <option key={m} value={m}>
                  {m}月
                </option>
              ))}
            </Select>
          </label>
        </div>
        <label className="flex items-center gap-2 text-[13px]">
          <span className="shrink-0 text-[var(--ink2)]">式</span>
          <Input
            value={formula}
            placeholder="例: 稼働日 × 8 + 10"
            onChange={(e) => setFormula(e.target.value)}
          />
        </label>
        {preview.data?.error && (
          <div className="text-[12px] text-[#b5562f]">{preview.data.error}</div>
        )}
      </div>

      <table className="mt-3 w-full text-[13px] tabular-nums">
        <thead>
          <tr className="text-left text-[11px] text-[var(--ink3)]">
            <th className="py-1 font-medium">月度</th>
            <th className="py-1 font-medium">稼働日</th>
            <th className="py-1 text-right font-medium">カレンダー上</th>
            <th className="py-1 text-right font-medium">標準稼働 h</th>
          </tr>
        </thead>
        <tbody>
          {months.map((m) => (
            <tr key={m.period} className="border-t border-[var(--line2)]">
              <td className="py-0.5">
                {m.period.slice(0, 4)}年{Number(m.period.slice(5))}月度
              </td>
              <td className="py-0.5">
                <Input
                  className="w-16 px-2 py-1 text-right"
                  inputMode="decimal"
                  value={days[m.period] ?? ''}
                  aria-label={`${m.period} の稼働日`}
                  onChange={(e) => setDays((d) => ({ ...d, [m.period]: e.target.value }))}
                />
              </td>
              <td className="py-0.5 text-right text-[var(--ink3)]">{m.calendar_days}</td>
              <td className="py-0.5 text-right">{formatPlanHours(m.hours ?? undefined)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {invalid && <div className="mt-1 text-[12px] text-[#b5562f]">稼働日は 0〜31 の数字です。</div>}

      <div className="mt-4 flex items-center gap-2">
        <Button variant="outline" onClick={fillFromCalendar} title="空欄の月に、カレンダー上の平日数を入れます">
          空欄をカレンダーから
        </Button>
        <span className="flex-1" />
        <Button variant="outline" onClick={onClose}>
          閉じる
        </Button>
        <Button
          variant="primary"
          onClick={() => save.mutate()}
          disabled={invalid || save.isPending || Boolean(preview.data?.error)}
        >
          保存
        </Button>
      </div>
    </>
  )
}
