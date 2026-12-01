import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>

/** In-memory tables supporting the calls resumeMailbox makes. */
const db = vi.hoisted(() => {
  const tables: Record<string, Row[]> = {}
  const from = (table: string) => {
    const filters: Array<(r: Row) => boolean> = []
    let patch: Row | null = null
    let start = 0
    let end = Number.POSITIVE_INFINITY
    const run = () => {
      const hit = (tables[table] ?? []).filter((r) => filters.every((f) => f(r)))
      if (patch) hit.forEach((r) => Object.assign(r, patch))
      const sliceEnd = Number.isFinite(end) ? end + 1 : undefined
      return hit.slice(start, sliceEnd).map((r) => ({ ...r }))
    }
    const builder: Record<string, unknown> = {
      select: () => builder,
      update: (p: Row) => ((patch = p), builder),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), builder),
      in: (c: string, values: unknown[]) => (filters.push((r) => values.includes(r[c])), builder),
      lte: (c: string, v: string) => (filters.push((r) => String(r[c]) <= v), builder),
      not: (c: string, op: string, v: unknown) => (
        filters.push((r) => (op === 'is' && v === null ? r[c] != null : r[c] !== v)),
        builder
      ),
      order: () => builder,
      range: (from: number, to: number) => ((start = from), (end = to), builder),
      maybeSingle: async () => ({ data: run()[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown) => resolve({ data: run(), error: null }),
    }
    return builder
  }
  return { tables, from }
})

vi.mock('../config/supabase', () => ({ supabaseAdmin: { from: db.from } }))

import { resumeDueMailboxes, resumeMailbox, scheduleMailboxResume } from './mailboxPause'

const HOUR = 3600 * 1000
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString()

beforeEach(() => {
  db.tables.mailboxes = [
    {
      id: 'mb-1',
      is_paused: true,
      paused_reason: 'high_bounce_rate',
      paused_at: iso(-48 * HOUR),
      paused_bounce_rate: 0.181,
      paused_bounced_count: 21,
      paused_total_count: 116,
      bounce_check_since: null,
      bounce_cooldown_days: 1,
      resume_at: iso(2 * 24 * HOUR),
      warmup_started_at: iso(-60 * 24 * HOUR),
      daily_email_limit: 18,
    },
  ]
  db.tables.email_queue = [
    ...Array.from({ length: 30 }, (_, i) => ({
      id: `overdue-${i}`,
      mailbox_id: 'mb-1',
      status: 'pending',
      send_on_weekends: false,
      scheduled_at: iso(-24 * HOUR + i * 60_000),
    })),
    { id: 'future', mailbox_id: 'mb-1', status: 'pending', send_on_weekends: false, scheduled_at: iso(10 * 24 * HOUR) },
    { id: 'other-mailbox', mailbox_id: 'mb-2', status: 'pending', send_on_weekends: false, scheduled_at: iso(-HOUR) },
  ]
  db.tables.email_logs = []
})

describe('resumeMailbox', () => {
  it('clears the pause and starts counting bounces from now', async () => {
    const before = Date.now()
    await resumeMailbox('mb-1')
    const mb = db.tables.mailboxes[0]
    expect(mb).toMatchObject({
      is_paused: false,
      paused_reason: null,
      paused_at: null,
      paused_bounce_rate: null,
      paused_bounced_count: null,
      paused_total_count: null,
      resume_at: null,
    })
    expect(new Date(mb.bounce_check_since as string).getTime()).toBeGreaterThanOrEqual(before)
  })

  it('spreads overdue emails over the send window instead of sending them at once', async () => {
    const result = await resumeMailbox('mb-1')
    expect(result).toEqual({ reopened_jobs: 0, rescheduled_jobs: 30 })

    const overdue = db.tables.email_queue
      .filter((j) => String(j.id).startsWith('overdue'))
      .map((j) => new Date(j.scheduled_at as string).getTime())
    expect(overdue.every((t) => t >= Date.now() - 1000)).toBe(true)
    // Daily limit 18: 30 emails need more than one day
    const days = new Set(overdue.map((t) => new Date(t).toISOString().slice(0, 10)))
    expect(days.size).toBeGreaterThan(1)
    // At least 3 minutes between consecutive sends
    const sorted = [...overdue].sort((a, b) => a - b)
    for (let i = 1; i < sorted.length; i++) expect(sorted[i] - sorted[i - 1]).toBeGreaterThanOrEqual(3 * 60_000)
  })

  it('reopens emails marked sent that were never delivered, and leaves real sends alone', async () => {
    const deliveredAt = iso(-2 * HOUR)
    const bouncedAt = iso(-3 * HOUR)
    const otherAt = iso(-HOUR)
    db.tables.email_queue.push(
      {
        id: 'unsent',
        mailbox_id: 'mb-1',
        lead_id: 'lead-unsent',
        step_id: 'step-1',
        status: 'sent',
        send_on_weekends: false,
        scheduled_at: iso(-HOUR),
        attempts: 2,
        last_error: 'closed without a log',
      },
      {
        id: 'delivered',
        mailbox_id: 'mb-1',
        lead_id: 'lead-sent',
        step_id: 'step-1',
        status: 'sent',
        send_on_weekends: false,
        scheduled_at: deliveredAt,
      },
      {
        id: 'bounced-job',
        mailbox_id: 'mb-1',
        lead_id: 'lead-bounced',
        step_id: 'step-1',
        status: 'sent',
        send_on_weekends: false,
        scheduled_at: bouncedAt,
      },
      {
        id: 'other-unsent',
        mailbox_id: 'mb-2',
        lead_id: 'lead-other',
        step_id: 'step-1',
        status: 'sent',
        send_on_weekends: false,
        scheduled_at: otherAt,
      }
    )
    db.tables.email_logs.push(
      { mailbox_id: 'mb-1', lead_id: 'lead-sent', step_id: 'step-1', status: 'sent' },
      { mailbox_id: 'mb-1', lead_id: 'lead-bounced', step_id: 'step-1', status: 'bounced' }
    )

    const result = await resumeMailbox('mb-1')
    expect(result).toMatchObject({ reopened_jobs: 1, rescheduled_jobs: 31 })

    const unsent = db.tables.email_queue.find((j) => j.id === 'unsent')!
    expect(unsent.status).toBe('pending')
    expect(unsent.attempts).toBe(0)
    expect(unsent.last_error).toBeNull()
    expect(new Date(unsent.scheduled_at as string).getTime()).toBeGreaterThanOrEqual(Date.now() - 1000)

    expect(db.tables.email_queue.find((j) => j.id === 'delivered')).toMatchObject({
      status: 'sent',
      scheduled_at: deliveredAt,
    })
    expect(db.tables.email_queue.find((j) => j.id === 'bounced-job')).toMatchObject({
      status: 'sent',
      scheduled_at: bouncedAt,
    })
    expect(db.tables.email_queue.find((j) => j.id === 'other-unsent')).toMatchObject({
      status: 'sent',
      scheduled_at: otherAt,
    })
  })

  it('keeps later emails and other mailboxes untouched', async () => {
    const future = db.tables.email_queue.find((j) => j.id === 'future')!.scheduled_at
    const other = db.tables.email_queue.find((j) => j.id === 'other-mailbox')!.scheduled_at
    await resumeMailbox('mb-1')
    expect(db.tables.email_queue.find((j) => j.id === 'future')!.scheduled_at).toBe(future)
    expect(db.tables.email_queue.find((j) => j.id === 'other-mailbox')!.scheduled_at).toBe(other)
  })

  it('returns null for an unknown mailbox', async () => {
    expect(await resumeMailbox('missing')).toBeNull()
  })
})

describe('scheduleMailboxResume', () => {
  it('counts the wait from when the mailbox was blocked', async () => {
    const blockedAt = Date.now() - 6 * HOUR
    db.tables.mailboxes[0].paused_at = new Date(blockedAt).toISOString()
    const result = await scheduleMailboxResume('mb-1', 2)
    const mb = db.tables.mailboxes[0]
    expect(mb.is_paused).toBe(true)
    expect(mb.paused_reason).toBe('high_bounce_rate')
    expect(result).toMatchObject({ bounce_cooldown_days: 2, resumed_now: false, rescheduled_jobs: 0 })
    const resumeAt = new Date(result!.resume_at).getTime()
    expect(resumeAt).toBeGreaterThanOrEqual(blockedAt + 2 * 24 * HOUR - 1000)
    expect(resumeAt).toBeLessThanOrEqual(blockedAt + 2 * 24 * HOUR + 1000)
    expect(mb.resume_at).toBe(result!.resume_at)
  })

  it('uses the mailbox default of 1 day, still counted from the block', async () => {
    const blockedAt = Date.now() - 6 * HOUR
    db.tables.mailboxes[0].paused_at = new Date(blockedAt).toISOString()
    const result = await scheduleMailboxResume('mb-1')
    expect(result!.bounce_cooldown_days).toBe(1)
    expect(result!.resumed_now).toBe(false)
    const resumeAt = new Date(result!.resume_at).getTime()
    expect(resumeAt).toBeGreaterThanOrEqual(blockedAt + 24 * HOUR - 1000)
    expect(resumeAt).toBeLessThanOrEqual(blockedAt + 24 * HOUR + 1000)
  })

  it('uses the wait saved on this mailbox when no wait is given', async () => {
    db.tables.mailboxes[0].bounce_cooldown_days = 10
    const blockedAt = new Date(db.tables.mailboxes[0].paused_at as string).getTime()
    const result = await scheduleMailboxResume('mb-1')
    expect(result).toMatchObject({ bounce_cooldown_days: 10, resumed_now: false })
    expect(new Date(result!.resume_at).getTime()).toBeGreaterThanOrEqual(blockedAt + 10 * 24 * HOUR - 1000)
  })

  it('resumes immediately when the wait since the block has already passed', async () => {
    const result = await scheduleMailboxResume('mb-1', 1)
    expect(result).toMatchObject({ bounce_cooldown_days: 1, resumed_now: true, rescheduled_jobs: 30 })
    expect(db.tables.mailboxes[0].is_paused).toBe(false)
    expect(db.tables.mailboxes[0].resume_at).toBeNull()
    expect(db.tables.mailboxes[0].bounce_cooldown_days).toBe(1)
  })

  it('rejects a wait that is not one of the allowed options', async () => {
    await expect(scheduleMailboxResume('mb-1', 7)).rejects.toThrow(/cooldown_days/)
  })

  it('returns null when the mailbox is missing or not paused', async () => {
    expect(await scheduleMailboxResume('missing', 1)).toBeNull()
    db.tables.mailboxes[0].is_paused = false
    expect(await scheduleMailboxResume('mb-1', 1)).toBeNull()
  })
})

describe('resumeDueMailboxes', () => {
  it('resumes only mailboxes whose wait has elapsed', async () => {
    db.tables.mailboxes.push({
      id: 'mb-later',
      is_paused: true,
      paused_reason: 'high_bounce_rate',
      resume_at: iso(5 * 24 * HOUR),
      warmup_started_at: iso(-60 * 24 * HOUR),
      daily_email_limit: 18,
    })
    db.tables.mailboxes[0].resume_at = iso(-HOUR)

    const resumed = await resumeDueMailboxes()
    expect(resumed).toBe(1)
    expect(db.tables.mailboxes[0].is_paused).toBe(false)
    expect(db.tables.mailboxes[0].resume_at).toBeNull()
    expect(db.tables.mailboxes.find((m) => m.id === 'mb-later')!.is_paused).toBe(true)
  })
})
