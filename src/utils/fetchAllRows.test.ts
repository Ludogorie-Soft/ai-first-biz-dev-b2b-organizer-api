import { describe, expect, it } from 'vitest'
import { fetchAllRows, SUPABASE_PAGE_SIZE } from './fetchAllRows'

describe('fetchAllRows', () => {
  it('reads the next page when the first page is full', async () => {
    const first = Array.from({ length: SUPABASE_PAGE_SIZE }, (_, i) => ({ id: i }))
    const second = [{ id: SUPABASE_PAGE_SIZE }, { id: SUPABASE_PAGE_SIZE + 1 }]
    const ranges: Array<[number, number]> = []

    const rows = await fetchAllRows<{ id: number }>((from, to) => {
      ranges.push([from, to])
      return Promise.resolve({ data: from === 0 ? first : second, error: null })
    })

    expect(ranges).toEqual([
      [0, SUPABASE_PAGE_SIZE - 1],
      [SUPABASE_PAGE_SIZE, SUPABASE_PAGE_SIZE * 2 - 1],
    ])
    expect(rows).toHaveLength(SUPABASE_PAGE_SIZE + 2)
  })

  it('stops when a page is shorter than the cap', async () => {
    const starts: number[] = []
    const rows = await fetchAllRows<{ id: number }>((from) => {
      starts.push(from)
      return Promise.resolve({ data: [{ id: 1 }], error: null })
    })

    expect(starts).toEqual([0])
    expect(rows).toEqual([{ id: 1 }])
  })

  it('throws instead of returning a partial list when a later page fails', async () => {
    await expect(
      fetchAllRows<number>((from) =>
        Promise.resolve({
          data: from === 0 ? Array.from({ length: SUPABASE_PAGE_SIZE }, (_, i) => i) : null,
          error: from === 0 ? null : { message: 'timeout' },
        })
      )
    ).rejects.toThrow('timeout')
  })
})
