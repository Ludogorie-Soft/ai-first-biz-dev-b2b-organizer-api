/** PostgREST returns at most this many rows unless the query sets a range. */
export const SUPABASE_PAGE_SIZE = 1000

type Page<T> = { data: T[] | null; error: { message: string } | null }

/**
 * Read every matching row. Pages are ordered by the caller so rows are not
 * skipped or repeated between requests.
 */
export async function fetchAllRows<T>(
  load: (from: number, to: number) => PromiseLike<Page<T>>
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += SUPABASE_PAGE_SIZE) {
    const { data, error } = await load(from, from + SUPABASE_PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    const page = data ?? []
    rows.push(...page)
    if (page.length < SUPABASE_PAGE_SIZE) return rows
  }
}
