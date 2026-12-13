import { supabaseAdmin } from '../config/supabase'
import { computeScheduledTimes, getDailyLimit } from './warmup'

/** Pause fields returned to the UI so it can explain why a mailbox is paused. */
export const MAILBOX_PAUSE_FIELDS =
  'is_paused, paused_reason, paused_at, paused_bounce_rate, paused_bounced_count, paused_total_count, bounce_cooldown_days, resume_at'

/** Days an admin can wait before a bounce-paused mailbox sends again. */
export const BOUNCE_COOLDOWN_DAYS = [1, 2, 3, 4, 5, 10] as const
export type BounceCooldownDays = (typeof BOUNCE_COOLDOWN_DAYS)[number]
export const DEFAULT_BOUNCE_COOLDOWN_DAYS: BounceCooldownDays = 1

export function isBounceCooldownDays(value: number): value is BounceCooldownDays {
  return (BOUNCE_COOLDOWN_DAYS as readonly number[]).includes(value)
}

export interface ResumeResult {
  /** Queue rows marked sent although no email was delivered, put back to pending. */
  reopened_jobs: number
  /** Overdue queued emails spread out again over the send window. */
  rescheduled_jobs: number
}

export interface ScheduledResume {
  resume_at: string
  bounce_cooldown_days: BounceCooldownDays
  /** True when the wait since the block had already passed, so sending restarts now. */
  resumed_now: boolean
  /** Queue rows put back to pending. Zero when sending restarts later. */
  reopened_jobs: number
  rescheduled_jobs: number
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * When sending may restart: `cooldownDays` after the mailbox was blocked.
 * If the block time is missing, the wait starts from `now`.
 */
export function resumeAtFromPause(pausedAt: string | null, cooldownDays: number, now = new Date()): Date {
  const parsed = pausedAt ? new Date(pausedAt) : now
  const start = Number.isNaN(parsed.getTime()) ? now : parsed
  return new Date(start.getTime() + cooldownDays * DAY_MS)
}

/**
 * Keeps a bounce-paused mailbox paused, and records when sending should restart.
 *
 * The chosen wait is saved on the mailbox (`bounce_cooldown_days`) and is the
 * default the next time an admin restores this inbox. It is counted from
 * `paused_at` (when sending was blocked), not from when the admin confirms.
 * Sending stays off until `resume_at`; a worker then calls `resumeMailbox`.
 * If that moment has already passed, the mailbox is resumed immediately.
 *
 * When `cooldownDays` is omitted, the mailbox's saved default is used (1 day
 * when it has never been set).
 *
 * Returns null when the mailbox does not exist or is not paused.
 */
export async function scheduleMailboxResume(
  mailboxId: string,
  cooldownDays?: number
): Promise<ScheduledResume | null> {
  const { data: existing, error: loadError } = await supabaseAdmin
    .from('mailboxes')
    .select('id, is_paused, paused_at, bounce_cooldown_days')
    .eq('id', mailboxId)
    .maybeSingle()
  if (loadError) throw new Error(`Failed to load mailbox: ${loadError.message}`)
  if (!existing) return null

  const mb = existing as { is_paused: boolean; paused_at: string | null; bounce_cooldown_days: number | null }
  if (!mb.is_paused) return null

  const stored = mb.bounce_cooldown_days
  const days = cooldownDays ?? (stored != null && isBounceCooldownDays(stored) ? stored : DEFAULT_BOUNCE_COOLDOWN_DAYS)
  if (!isBounceCooldownDays(days)) {
    throw new Error(`cooldown_days must be one of ${BOUNCE_COOLDOWN_DAYS.join(', ')}`)
  }

  const resumeAt = resumeAtFromPause(mb.paused_at, days)
  if (resumeAt.getTime() <= Date.now()) {
    const { data: saved, error: saveError } = await supabaseAdmin
      .from('mailboxes')
      .update({ bounce_cooldown_days: days })
      .eq('id', mailboxId)
      .eq('is_paused', true)
      .select('id')
      .maybeSingle()
    if (saveError) throw new Error(`Failed to save bounce cooldown: ${saveError.message}`)
    if (!saved) return null
    const resumed = await resumeMailbox(mailboxId)
    if (!resumed) return null
    return {
      resume_at: resumeAt.toISOString(),
      bounce_cooldown_days: days,
      resumed_now: true,
      reopened_jobs: resumed.reopened_jobs,
      rescheduled_jobs: resumed.rescheduled_jobs,
    }
  }

  const { data: updated, error } = await supabaseAdmin
    .from('mailboxes')
    .update({ bounce_cooldown_days: days, resume_at: resumeAt.toISOString() })
    .eq('id', mailboxId)
    .eq('is_paused', true)
    .select('resume_at, bounce_cooldown_days')
    .maybeSingle()
  if (error) throw new Error(`Failed to schedule mailbox resume: ${error.message}`)
  if (!updated) return null

  const row = updated as { resume_at: string; bounce_cooldown_days: BounceCooldownDays }
  return {
    resume_at: row.resume_at,
    bounce_cooldown_days: row.bounce_cooldown_days,
    resumed_now: false,
    reopened_jobs: 0,
    rescheduled_jobs: 0,
  }
}

/**
 * Resumes mailboxes whose bounce cooldown has elapsed.
 * Called by the email worker. Returns how many mailboxes were resumed.
 */
export async function resumeDueMailboxes(now = new Date()): Promise<number> {
  const { data, error } = await supabaseAdmin
    .from('mailboxes')
    .select('id')
    .eq('is_paused', true)
    .not('resume_at', 'is', null)
    .lte('resume_at', now.toISOString())
  if (error) throw new Error(`Failed to load mailboxes due to resume: ${error.message}`)

  const rows = (data ?? []) as { id: string }[]
  for (const row of rows) {
    await resumeMailbox(row.id)
  }
  return rows.length
}

/**
 * Resumes a paused mailbox.
 *
 * - Emails marked sent without a delivery record are put back to pending, so a
 *   campaign continues from the lead it never actually reached.
 * - Emails that became due while paused would otherwise all go out at once;
 *   they are spread over the working window with the usual gaps and daily
 *   limit. Emails scheduled for later keep their time.
 * - Then clears the pause, its reason, and any scheduled resume time, and sets
 *   bounce_check_since to now so the bounce-rate check only counts emails sent
 *   from now on and the old bounces do not pause it again.
 *
 * The queue is restored before the pause is cleared. A short request limit can
 * otherwise unpause the mailbox and be cut off before those rows are rewritten,
 * and a second restore does nothing because the mailbox is no longer paused.
 *
 * Returns null when the mailbox does not exist.
 */
export async function resumeMailbox(mailboxId: string): Promise<ResumeResult | null> {
  const now = new Date()
  const spread = await continueMailboxQueue(mailboxId, now)
  if (!spread) return null

  const { data: mailbox, error } = await supabaseAdmin
    .from('mailboxes')
    .update({
      is_paused: false,
      paused_reason: null,
      paused_at: null,
      paused_bounce_rate: null,
      paused_bounced_count: null,
      paused_total_count: null,
      resume_at: null,
      bounce_check_since: now.toISOString(),
    })
    .eq('id', mailboxId)
    .select('id')
    .maybeSingle()
  if (error) throw new Error(`Failed to resume mailbox: ${error.message}`)
  if (!mailbox) return null

  return spread
}

const PAGE_SIZE = 1000
/** A log in one of these statuses means the email left the mailbox. */
const DELIVERED_LOG_STATUSES = ['sent', 'bounced']

/**
 * Puts this mailbox's queue back on the send window without changing its pause.
 *
 * Queue rows marked sent that have no sent or bounced log are reopened: the
 * lead never received that step. Those rows and any overdue pending rows are
 * spread through the working hours with the usual gaps and daily limit.
 * Follow-ups already scheduled for later stay where they are.
 *
 * Returns null when the mailbox does not exist.
 */
export async function continueMailboxQueue(mailboxId: string, now = new Date()): Promise<ResumeResult | null> {
  const { data: mailbox, error } = await supabaseAdmin
    .from('mailboxes')
    .select('id, warmup_started_at, daily_email_limit')
    .eq('id', mailboxId)
    .maybeSingle()
  if (error) throw new Error(`Failed to load mailbox: ${error.message}`)
  if (!mailbox) return null

  const mb = mailbox as { warmup_started_at: string | null; daily_email_limit: number }
  return spreadMailboxQueue(
    mailboxId,
    getDailyLimit(mb.warmup_started_at ? new Date(mb.warmup_started_at) : null, mb.daily_email_limit),
    now
  )
}

async function fetchPage<T>(
  load: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>
): Promise<T[]> {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await load(from, from + PAGE_SIZE - 1)
    if (error) throw new Error(error.message)
    const page = data ?? []
    rows.push(...page)
    if (page.length < PAGE_SIZE) return rows
  }
}

interface QueueRow {
  id: string
  send_on_weekends: boolean
  scheduled_at: string
}

interface QueueSlot extends QueueRow {
  /** True when this row is still marked sent and must be put back to pending. */
  reopen: boolean
}

/**
 * One schedule for overdue pending jobs and for sent jobs that were never
 * delivered. Each reopened row is set to pending with its new time in the
 * same write, so a worker cannot send the whole backlog at once.
 */
async function spreadMailboxQueue(mailboxId: string, dailyLimit: number, now: Date): Promise<ResumeResult> {
  const undelivered = await findUndeliveredJobs(mailboxId)
  const overdue = await fetchPage<QueueRow>((from, to) =>
    supabaseAdmin
      .from('email_queue')
      .select('id, send_on_weekends, scheduled_at')
      .eq('mailbox_id', mailboxId)
      .eq('status', 'pending')
      .lte('scheduled_at', now.toISOString())
      .order('scheduled_at')
      .range(from, to)
  )

  const jobs = [...overdue.map((job) => ({ ...job, reopen: false })), ...undelivered].sort((a, b) =>
    a.scheduled_at.localeCompare(b.scheduled_at)
  )
  if (jobs.length === 0) return { reopened_jobs: 0, rescheduled_jobs: 0 }

  // One schedule for the mailbox; stay off weekends unless every job allows them
  const sendOnWeekends = jobs.every((job) => job.send_on_weekends)
  const times = computeScheduledTimes(jobs.length, dailyLimit, now, sendOnWeekends)
  const updatedAt = new Date().toISOString()

  // One round of writes. Doing them one after another can outlast the API
  // request limit and leave the mailbox unpaused with the queue still closed.
  await Promise.all(
    jobs.map(async (job, i) => {
      const scheduledAt = times[i].toISOString()
      const { error } = await supabaseAdmin
        .from('email_queue')
        .update(
          job.reopen
            ? { status: 'pending', attempts: 0, last_error: null, scheduled_at: scheduledAt, updated_at: updatedAt }
            : { scheduled_at: scheduledAt, updated_at: updatedAt }
        )
        .eq('id', job.id)
        .eq('status', job.reopen ? 'sent' : 'pending')
      if (error) throw new Error(`Failed to reschedule job ${job.id}: ${error.message}`)
    })
  )

  return { reopened_jobs: undelivered.length, rescheduled_jobs: jobs.length }
}

async function findUndeliveredJobs(mailboxId: string): Promise<QueueSlot[]> {
  const sentJobs = await fetchPage<{
    id: string
    lead_id: string
    step_id: string
    send_on_weekends: boolean
    scheduled_at: string
  }>((from, to) =>
    supabaseAdmin
      .from('email_queue')
      .select('id, lead_id, step_id, send_on_weekends, scheduled_at')
      .eq('mailbox_id', mailboxId)
      .eq('status', 'sent')
      .order('scheduled_at')
      .range(from, to)
  )
  if (sentJobs.length === 0) return []

  const logs = await fetchPage<{ lead_id: string; step_id: string }>((from, to) =>
    supabaseAdmin
      .from('email_logs')
      .select('lead_id, step_id')
      .eq('mailbox_id', mailboxId)
      .in('status', DELIVERED_LOG_STATUSES)
      .range(from, to)
  )
  const delivered = new Set(logs.map((log) => `${log.lead_id}|${log.step_id}`))

  return sentJobs
    .filter((job) => !delivered.has(`${job.lead_id}|${job.step_id}`))
    .map((job) => ({
      id: job.id,
      send_on_weekends: job.send_on_weekends,
      scheduled_at: job.scheduled_at,
      reopen: true,
    }))
}
