// 月次計画の設定: どのシートのどの列を指図・担当とみなすか、指図の名称と無効工数の印。
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import * as api from '@/api/client'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { Input } from '@/components/ui/Input'
import { Select } from '@/components/ui/Select'
import { SashizuImportModal } from '@/components/settings/SashizuImportModal'
import { toast } from '@/lib/toast'
import type { MonthlyOption, MonthlyPlanSettings } from '@/types/monthlyPlan'

export function MonthlyPlanSettingsModal({
  settings,
  onClose,
}: {
  settings: MonthlyPlanSettings
  onClose: () => void
}) {
  const qc = useQueryClient()
  const [sheetId, setSheetId] = useState(settings.sheet_id ?? 0)
  const [sashizuId, setSashizuId] = useState(settings.sashizu_column_id ?? 0)
  const [assigneeId, setAssigneeId] = useState(settings.assignee_column_id ?? 0)
  // 編集した分だけ持つ（列を切り替えたら、その列の保存値から始まる）。
  const [edits, setEdits] = useState<Record<string, MonthlyOption>>({})
  const [file, setFile] = useState<File | null>(null)

  const sheet = settings.sheets.find((s) => s.id === sheetId)
  const columns = sheet?.columns ?? []
  const sashizu = columns.find((c) => c.id === sashizuId && c.type === 'dropdown')
  const options = (sashizu?.options ?? []).map((o) => edits[`${sashizuId}:${o.value}`] ?? o)
  const ready = sheet && sashizu && columns.some((c) => c.id === assigneeId && c.type === 'member')

  const edit = (o: MonthlyOption) => setEdits((e) => ({ ...e, [`${sashizuId}:${o.value}`]: o }))

  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['monthly-plan'] })
    void qc.invalidateQueries({ queryKey: ['monthly-plan-settings'] })
    void qc.invalidateQueries({ queryKey: ['sheet'] })
  }
  const save = useMutation({
    mutationFn: () =>
      api.saveMonthlyPlanSettings({
        sheet_id: sheetId,
        sashizu_column_id: sashizuId,
        assignee_column_id: assigneeId,
        options,
      }),
    onSuccess: () => {
      refresh()
      toast.show('月次計画の設定を保存しました', 'success', 2000)
      onClose()
    },
    onError: () => toast.show('設定を保存できませんでした。', 'error'),
  })
  const clear = useMutation({
    mutationFn: api.clearInheritedSashizu,
    onSuccess: ({ cleared }) => {
      refresh()
      toast.show(`子タスク ${cleared} 件の指図を空にしました（親に従います）`, 'success', 3000)
    },
    onError: () => toast.show('空にできませんでした。', 'error'),
  })

  const columnSelect = (
    label: string,
    type: 'dropdown' | 'member',
    value: number,
    onChange: (v: number) => void,
  ) => (
    <label className="flex items-center gap-3 text-[13px]">
      <span className="w-20 shrink-0 text-[var(--ink2)]">{label}</span>
      <Select value={String(value)} onChange={(e) => onChange(Number(e.target.value))}>
        <option value="0">選んでください</option>
        {columns
          .filter((c) => c.type === type)
          .map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
      </Select>
    </label>
  )

  // 取り込み先は保存済みの指図の列。画面で切り替えた・直した内容が未保存のうちは押せない。
  const importable =
    sheetId === settings.sheet_id &&
    sashizuId === settings.sashizu_column_id &&
    Object.keys(edits).length === 0

  // 2つのダイアログは重ねない（Esc で両方閉じてしまう）。
  if (file) return <SashizuImportModal file={file} onClose={() => setFile(null)} />

  return (
    <Modal title="月次計画の設定" onClose={onClose} widthClass="w-[520px]">
      <div className="space-y-2.5">
        <label className="flex items-center gap-3 text-[13px]">
          <span className="w-20 shrink-0 text-[var(--ink2)]">シート</span>
          <Select
            value={String(sheetId)}
            onChange={(e) => {
              setSheetId(Number(e.target.value))
              setSashizuId(0)
              setAssigneeId(0)
            }}
          >
            <option value="0">選んでください</option>
            {settings.sheets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </label>
        {columnSelect('担当の列', 'member', assigneeId, setAssigneeId)}
        {columnSelect('指図の列', 'dropdown', sashizuId, setSashizuId)}
      </div>

      {sashizu && (
        <>
          <div className="mt-4 flex items-center gap-2 text-[12px] text-[var(--ink3)]">
            <span className="flex-1">指図の名称と無効工数（削除はシート設定の選択肢で行います）</span>
            <label
              className={
                importable
                  ? 'cursor-pointer rounded-[9px] border border-[var(--line)] px-2 py-1 text-[var(--ink)]'
                  : 'rounded-[9px] border border-[var(--line)] px-2 py-1 opacity-50'
              }
              title={importable ? undefined : '先に保存してください'}
            >
              Excel から取り込む
              <input
                type="file"
                accept=".xlsx,.xlsm"
                className="sr-only"
                disabled={!importable}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null)
                  e.target.value = ''
                }}
              />
            </label>
          </div>
          <table className="mt-1 w-full text-[13px]">
            <thead>
              <tr className="text-left text-[11px] text-[var(--ink3)]">
                <th className="py-1 font-medium">指図</th>
                <th className="py-1 font-medium">名称</th>
                <th className="py-1 text-center font-medium">無効工数</th>
              </tr>
            </thead>
            <tbody>
              {options.map((o) => (
                <tr key={o.value} className="border-t border-[var(--line2)]">
                  <td className="py-1 pr-2 font-medium">{o.value}</td>
                  <td className="py-1 pr-2">
                    <Input
                      value={o.label}
                      aria-label={`${o.value} の名称`}
                      onChange={(e) => edit({ ...o, label: e.target.value })}
                    />
                  </td>
                  <td className="py-1 text-center">
                    <input
                      type="checkbox"
                      checked={o.invalid}
                      aria-label={`${o.value} は無効工数`}
                      onChange={(e) => edit({ ...o, invalid: e.target.checked })}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {options.length === 0 && (
            <div className="py-2 text-[12px] text-[var(--ink3)]">
              この列にはまだ選択肢がありません。
            </div>
          )}
          <div className="mt-2 text-[12px] text-[var(--ink3)]">
            指図が空の子タスクは、親の指図で集計します。保存すると、この列の「子タスクに引き継ぐ」はオフになります。
          </div>
          {sashizu.redundant_children > 0 && (
            <div className="mt-2 flex items-center gap-2 rounded-[9px] border border-[var(--line)] p-2 text-[12px]">
              <span className="flex-1">
                親と同じ指図がコピーされた子タスクが {sashizu.redundant_children}{' '}
                件あります。このままだと、親の指図を付け替えても子は変わりません。
              </span>
              <Button variant="outline" onClick={() => clear.mutate()} disabled={clear.isPending}>
                子の指図を空にする
              </Button>
            </div>
          )}
        </>
      )}

      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>閉じる</Button>
        <Button variant="primary" onClick={() => save.mutate()} disabled={!ready || save.isPending}>
          保存
        </Button>
      </div>
    </Modal>
  )
}
