// 指図の一覧を Excel から取り込む。列は見出しから推測した値を初期値にして選び直せる。
// 反映するのは、ここに出している内容そのもの（足すか直すだけで、消さない）。
import { useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import * as api from '@/api/client'
import { Modal } from '@/components/ui/Modal'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { ApiError } from '@/lib/http'
import { toast } from '@/lib/toast'
import type { SashizuItem, SashizuReadOptions } from '@/types/monthlyPlan'

const AUTO: SashizuReadOptions = {
  sheetName: '',
  headerRow: 0,
  codeColumn: -1,
  nameColumn: -1,
  invalidColumn: -1,
}

const describe = (label: string, invalid: boolean) =>
  `${label || '（名称なし）'}${invalid ? '・無効工数' : ''}`

export function SashizuImportModal({ file, onClose }: { file: File; onClose: () => void }) {
  const qc = useQueryClient()
  const [options, setOptions] = useState(AUTO)
  const preview = useQuery({
    queryKey: ['sashizu-preview', file.name, file.lastModified, file.size, options],
    queryFn: () => api.previewSashizuImport(file, options),
    placeholderData: keepPreviousData,
    refetchOnWindowFocus: false,
    retry: false,
    gcTime: 0,
  })
  const data = preview.data
  const changes = data?.items.filter((i) => i.status !== 'same') ?? []

  const apply = useMutation({
    mutationFn: () => api.applySashizuImport(data!.column_id, changes),
    onSuccess: (settings) => {
      qc.setQueryData(['monthly-plan-settings'], settings)
      void qc.invalidateQueries({ queryKey: ['monthly-plan'] })
      void qc.invalidateQueries({ queryKey: ['sheet'] })
      toast.show(`指図を ${changes.length} 件取り込みました`, 'success', 2500)
      onClose()
    },
    onError: (e) => toast.show(e instanceof ApiError ? e.message : '取り込めませんでした。', 'error'),
  })

  // 列や行を選び直すときは、いま出ている推測の値を引き継ぐ。
  const choose = (patch: Partial<SashizuReadOptions>) =>
    setOptions({
      sheetName: data?.sheet_name ?? '',
      headerRow: data?.header_row ?? 0,
      codeColumn: data?.code_column ?? -1,
      nameColumn: data?.name_column ?? -1,
      invalidColumn: data?.invalid_column ?? -1,
      ...patch,
    })

  const columnSelect = (
    label: string,
    value: number,
    key: 'codeColumn' | 'nameColumn' | 'invalidColumn',
    empty: string,
  ) => (
    <label className="flex items-center gap-2 text-[13px]">
      <span className="w-20 shrink-0 text-[var(--ink2)]">{label}</span>
      <Select value={String(value)} onChange={(e) => choose({ [key]: Number(e.target.value) })}>
        <option value="0">{empty}</option>
        {data?.headers.map((h, i) => (
          <option key={i} value={i + 1}>
            {i + 1}列目{h ? `：${h}` : ''}
          </option>
        ))}
      </Select>
    </label>
  )

  return (
    <Modal title="指図の一覧を取り込む" onClose={onClose} widthClass="w-[560px]">
      {preview.isError && (
        <div className="text-[13px] text-[#b5562f]">
          {preview.error instanceof ApiError ? preview.error.message : '読み込めませんでした。'}
        </div>
      )}
      {preview.isPending && <div className="text-[13px] text-[var(--ink3)]">読み込んでいます…</div>}
      {data && (
        <>
          <div className="space-y-2">
            <label className="flex items-center gap-2 text-[13px]">
              <span className="w-20 shrink-0 text-[var(--ink2)]">シート</span>
              <Select
                value={data.sheet_name}
                onChange={(e) => setOptions({ ...AUTO, sheetName: e.target.value })}
              >
                {data.sheets.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            </label>
            <label className="flex items-center gap-2 text-[13px]">
              <span className="w-20 shrink-0 text-[var(--ink2)]">見出しの行</span>
              <Select
                value={String(data.header_row)}
                onChange={(e) =>
                  setOptions({ ...AUTO, sheetName: data.sheet_name, headerRow: Number(e.target.value) })
                }
              >
                {Array.from({ length: Math.max(10, data.header_row) }, (_, i) => i + 1).map((n) => (
                  <option key={n} value={n}>
                    {n}行目
                  </option>
                ))}
              </Select>
            </label>
            {columnSelect('指図の列', data.code_column, 'codeColumn', '選んでください')}
            {columnSelect('名称の列', data.name_column, 'nameColumn', '使わない（今の名称のまま）')}
            {columnSelect('無効工数の列', data.invalid_column, 'invalidColumn', '使わない（今の印のまま）')}
            <div className="text-[11.5px] text-[var(--ink3)]">
              列は見出しから推測しています。違っていれば選び直してください。
            </div>
          </div>

          {data.code_column > 0 && (
            <>
              <div className="mt-3 text-[12px] text-[var(--ink2)]">
                追加 {data.items.filter((i) => i.status === 'new').length} 件・変更{' '}
                {data.items.filter((i) => i.status === 'update').length} 件・変更なし{' '}
                {data.items.length - changes.length} 件
              </div>
              {changes.length > 0 && (
                <div className="mt-1 max-h-[32vh] overflow-auto">
                  <table className="w-full text-[13px]">
                    <tbody>
                      {changes.map((i) => (
                        <Change key={i.value} item={i} />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {data.not_in_file.length > 0 && (
                <div className="mt-2 text-[12px] text-[var(--ink3)]">
                  ファイルに無い指図は残します：{data.not_in_file.join('、')}
                </div>
              )}
            </>
          )}
          {data.skipped.length > 0 && (
            <ul className="mt-2 max-h-[16vh] overflow-auto text-[12px] text-[#b5562f]">
              {data.skipped.map((s, i) => (
                <li key={i}>
                  {s.row}行目：{s.reason}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="outline" onClick={onClose}>
          戻る
        </Button>
        <Button
          variant="primary"
          onClick={() => apply.mutate()}
          disabled={!changes.length || preview.isFetching || preview.isError || apply.isPending}
        >
          {changes.length} 件を取り込む
        </Button>
      </div>
    </Modal>
  )
}

function Change({ item }: { item: SashizuItem }) {
  return (
    <tr className="border-t border-[var(--line2)]">
      <td className="w-12 py-1 text-[11px] text-[var(--ink3)]">
        {item.status === 'new' ? '追加' : '変更'}
      </td>
      <td className="py-1 pr-3 font-medium">{item.value}</td>
      <td className="py-1">
        {item.status === 'update' && (
          <span className="text-[var(--ink3)]">{describe(item.old_label, item.old_invalid)} → </span>
        )}
        {describe(item.label, item.invalid)}
      </td>
    </tr>
  )
}
