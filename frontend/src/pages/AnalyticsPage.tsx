// 分析 — 個人・組織・自由分析・打ち手。設計は docs/ANALYTICS_PROPOSAL.md。
import { PageHeader } from '@/components/PageHeader'
import { Tabs } from '@/components/ui/Tabs'
import { useAuth } from '@/hooks/useAuth'
import { usePersistentState } from '@/hooks/usePersistentState'
import { PersonTab } from '@/components/analytics/PersonTab'
import { OrgTab } from '@/components/analytics/OrgTab'
import { ExploreTab } from '@/components/analytics/ExploreTab'
import { ActionsTab } from '@/components/analytics/ActionsTab'

type TabKey = 'person' | 'org' | 'explore' | 'actions'
const TABS = [
  { key: 'person', label: '個人' },
  { key: 'org', label: '組織' },
  { key: 'explore', label: '自由分析' },
  { key: 'actions', label: '打ち手' },
] as const

export function AnalyticsPage() {
  const { user } = useAuth()
  const [tab, setTab] = usePersistentState<TabKey>('view:analytics:tab', 'person')
  return (
    <div className="pb-10">
      <PageHeader title="分析" subtitle="日報とスケジュールから、時間の使い方・成果・打ち手を見る" />
      <Tabs tabs={TABS} active={tab} onChange={setTab} className="mb-3 px-[22px]" />
      {tab === 'person' && <PersonTab currentUserId={String(user?.id ?? '')} />}
      {tab === 'org' && <OrgTab />}
      {tab === 'explore' && <ExploreTab />}
      {tab === 'actions' && <ActionsTab isAdmin={user?.role === 'admin'} />}
    </div>
  )
}
