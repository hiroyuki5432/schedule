import { describe, expect, it } from 'vitest'
import { splitByBusinessDays, weekBusinessDays } from './effortSplit'

describe('splitByBusinessDays', () => {
  it('splits by business days and sums exactly', () => {
    // 2026-05-04 の週は 5/4・5/5・5/6 が祝日 → 営業日 2。他の週は 5。
    const weeks = ['2026-04-27', '2026-05-04', '2026-05-11', '2026-05-18']
    expect(weeks.map((w) => weekBusinessDays(w))).toEqual([4, 2, 5, 5]) // 4/29 昭和の日
    const parts = splitByBusinessDays(100, weeks)
    expect(Math.round(parts.reduce((a, b) => a + b, 0) * 100)).toBe(10000)
    expect(parts[1]).toBeLessThan(parts[2])
  })
  it('org holidays reduce the weight', () => {
    expect(weekBusinessDays('2026-05-11', ['2026-05-12'])).toBe(4)
  })
  it('zero total clears every week', () => {
    expect(splitByBusinessDays(0, ['2026-05-11', '2026-05-18'])).toEqual([0, 0])
  })
  it('remainder goes to the week with the most business days', () => {
    const parts = splitByBusinessDays(10, ['2026-05-11', '2026-05-18', '2026-05-25'])
    expect(parts).toEqual([3.34, 3.33, 3.33])
  })
})
