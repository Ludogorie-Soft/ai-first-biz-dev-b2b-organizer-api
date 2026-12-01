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
  /** Overdue queued emails spread out again over the send window. */
  rescheduled_jobs: number
}

export interface ScheduledResume {
  resume_at: string
  bounce_cooldown_days: BounceCooldownDays
  /** True when the wait since the block had already passed, so sending restarts now. */
  resumed_now: boolean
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
  return { resume_at: row.resume_at, bounce_cooldown_days: row.bounce_cooldown_days, resumed_now: false, rescheduled_jobs: 0 }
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
 * - Clears the pause, its reason, and any scheduled resume time.
 * - Sets bounce_check_since to now, so the bounce-rate check only counts
 *   emails sent from now on and the old bounces do not pause it again.
 * - Emails that became due while paused would otherwise all go out at once;
 *   they are spread over the working window with the usual gaps and daily
 *   limit. Emails scheduled for later keep their time.
 *
 * Returns null when the mailbox does not exist.
 */
export async function resumeMailbox(mailboxId: string): Promise<ResumeResult | null> {
  const now = new Date()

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
    .select('id, warmup_started_at, daily_email_limit')
    .maybeSingle()
  if (error) throw new Error(`Failed to resume mailbox: ${error.message}`)
  if (!mailbox) return null

  const mb = mailbox as { warmup_started_at: string | null; daily_email_limit: number }
  const dailyLimit = getDailyLimit(mb.warmup_started_at ? new Date(mb.warmup_started_at) : null, mb.daily_email_limit)

  const { data: jobs, error: jobsError } = await supabaseAdmin
    .from('email_queue')
    .select('id, send_on_weekends')
    .eq('mailbox_id', mailboxId)
    .eq('status', 'pending')
    .lte('scheduled_at', now.toISOString())
    .order('scheduled_at')
  if (jobsError) throw new Error(`Failed to load queued jobs: ${jobsError.message}`)

  const rows = (jobs ?? []) as { id: string; send_on_weekends: boolean }[]
  if (rows.length === 0) return { rescheduled_jobs: 0 }

  // One schedule for the mailbox; stay off weekends unless every job allows them
  const sendOnWeekends = rows.every((r) => r.send_on_weekends)
  const times = computeScheduledTimes(rows.length, dailyLimit, now, sendOnWeekends)

  let rescheduled = 0
  for (let i = 0; i < rows.length; i++) {
    const { error: updateError } = await supabaseAdmin
      .from('email_queue')
      .update({ scheduled_at: times[i].toISOString(), updated_at: new Date().toISOString() })
      .eq('id', rows[i].id)
      .eq('status', 'pending')
    if (updateError) throw new Error(`Failed to reschedule job ${rows[i].id}: ${updateError.message}`)
    rescheduled++
  }
  return { rescheduled_jobs: rescheduled }
}
