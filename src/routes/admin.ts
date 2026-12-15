import { Router, Request, Response, NextFunction } from 'express'
import { z } from 'zod'
import { supabaseAdmin } from '../config/supabase'
import { authMiddleware } from '../middleware/auth'
import { sesClient } from '../config/ses'
import { GetIdentityVerificationAttributesCommand } from '@aws-sdk/client-ses'
import { enqueueCampaignJobs } from '../utils/enqueueCampaignJobs'
import { getWarmupStatus } from '../utils/warmup'
import { setMailboxWarmup } from '../utils/mailboxWarmup'
import {
  isBounceCooldownDays,
  MAILBOX_PAUSE_FIELDS,
  scheduleMailboxResume,
} from '../utils/mailboxPause'
import { fetchAllRows } from '../utils/fetchAllRows'

function getMondayUtcMidnight(): Date {
  const monday = new Date()
  monday.setUTCHours(0, 0, 0, 0)
  const daysFromMonday = (monday.getUTCDay() + 6) % 7
  monday.setUTCDate(monday.getUTCDate() - daysFromMonday)
  return monday
}

const router = Router()
router.use(authMiddleware)

// Only global_admin users may access these endpoints
function globalAdminOnly(req: Request, res: Response, next: NextFunction): void {
  if (req.user.role !== 'global_admin') {
    res.status(403).json({ error: 'Global admin access required' })
    return
  }
  next()
}
router.use(globalAdminOnly)

/**
 * @swagger
 * /admin/mailboxes:
 *   get:
 *     summary: List all pending mailboxes across all companies (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Array of pending mailboxes with company info and pending campaign count
 */
router.get('/mailboxes', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { data, error } = await supabaseAdmin
      .from('mailboxes')
      .select(`
        id, email, ses_status, is_paused, created_at,
        company:companies(id, name),
        campaign_mailboxes(campaign:campaigns(id, status))
      `)
      .eq('ses_status', 'pending')
      .order('created_at', { ascending: false })

    if (error) {
      res.status(400).json({ error: error.message })
      return
    }

    const result = (data ?? []).map((mb: any) => {
      const pendingCampaigns = (mb.campaign_mailboxes ?? []).filter(
        (cm: any) => cm.campaign?.status === 'pending_mailbox_approval'
      )
      return {
        id: mb.id,
        email: mb.email,
        ses_status: mb.ses_status,
        created_at: mb.created_at,
        company_id: mb.company?.id,
        company_name: mb.company?.name,
        pending_campaign_count: pendingCampaigns.length,
      }
    })

    res.json(result)
  } catch (err) {
    next(err)
  }
})

/**
 * @swagger
 * /admin/mailboxes/{id}/approve:
 *   patch:
 *     summary: Approve a mailbox (mark as active in SES) — global admin only
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Mailbox approved, waiting campaigns activated where possible
 *       404:
 *         description: Mailbox not found
 */
router.patch('/mailboxes/:id/approve', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(400).json({ error: 'Invalid mailbox ID' })
    return
  }

  try {
    // 1. Fetch the mailbox to get the email address
    const { data: mailbox, error: mbErr } = await supabaseAdmin
      .from('mailboxes')
      .select('id, email, company_id')
      .eq('id', req.params.id)
      .single()

    if (mbErr || !mailbox) {
      res.status(404).json({ error: 'Mailbox not found' })
      return
    }

    // 2. Check that the identity is actually verified in SES before approving
    const verificationResult = await sesClient.send(
      new GetIdentityVerificationAttributesCommand({ Identities: [mailbox.email] })
    )
    const attr = verificationResult.VerificationAttributes?.[mailbox.email]
    if (!attr || attr.VerificationStatus !== 'Success') {
      res.status(400).json({
        error: 'ses_not_verified',
        ses_verification_status: attr?.VerificationStatus ?? 'NotStarted',
      })
      return
    }

    // 3. Mark the mailbox as active in our database
    await supabaseAdmin
      .from('mailboxes')
      .update({ ses_status: 'active' })
      .eq('id', req.params.id)

    // 4. Find all pending_mailbox_approval campaigns that use this mailbox
    const { data: linkedCampaigns } = await supabaseAdmin
      .from('campaign_mailboxes')
      .select('campaign_id')
      .eq('mailbox_id', req.params.id)

    if (!linkedCampaigns || linkedCampaigns.length === 0) {
      res.json({ mailbox, activated_campaigns: 0 })
      return
    }

    const campaignIds = linkedCampaigns.map((r: { campaign_id: string }) => r.campaign_id)

    // 5. Filter to only those with status pending_mailbox_approval
    const { data: pendingCampaigns } = await supabaseAdmin
      .from('campaigns')
      .select('id')
      .in('id', campaignIds)
      .eq('status', 'pending_mailbox_approval')

    if (!pendingCampaigns || pendingCampaigns.length === 0) {
      res.json({ mailbox, activated_campaigns: 0 })
      return
    }

    // 6. For each pending campaign, check if ALL its mailboxes are now active
    const campaignsToActivate: string[] = []

    for (const camp of pendingCampaigns) {
      const { data: campMailboxes } = await supabaseAdmin
        .from('campaign_mailboxes')
        .select('mailbox_id, mailbox:mailboxes(ses_status)')
        .eq('campaign_id', camp.id)

      const allActive = (campMailboxes ?? []).every(
        (cm: any) => cm.mailbox?.ses_status === 'active'
      )
      if (allActive) {
        campaignsToActivate.push(camp.id)
      }
    }

    // 7. Activate the qualifying campaigns and enqueue jobs for existing leads
    if (campaignsToActivate.length > 0) {
      await supabaseAdmin
        .from('campaigns')
        .update({ status: 'active' })
        .in('id', campaignsToActivate)

      // Enqueue step-1 jobs for leads already imported while the campaign was pending
      for (const campId of campaignsToActivate) {
        const { data: existingLeads } = await supabaseAdmin
          .from('leads')
          .select('id')
          .eq('campaign_id', campId)
          .eq('status', 'active')

        if (existingLeads && existingLeads.length > 0) {
          const leadIds = existingLeads.map((l: { id: string }) => l.id)
          await enqueueCampaignJobs(campId, leadIds).catch((e: Error) =>
            console.error(`[Admin] Failed to enqueue jobs for campaign ${campId}:`, e.message)
          )
        }
      }
    }

    res.json({ mailbox, activated_campaigns: campaignsToActivate.length })
  } catch (err) {
    next(err)
  }
})

/**
 * @swagger
 * /admin/mailboxes/{id}/approve-domain:
 *   patch:
 *     summary: Approve a mailbox by skipping the SES email check (domain is approved in SES) — global admin only
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Mailbox approved, waiting campaigns activated where possible
 *       404:
 *         description: Mailbox not found
 */
router.patch('/mailboxes/:id/approve-domain', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(400).json({ error: 'Invalid mailbox ID' })
    return
  }

  try {
    // 1. Fetch the mailbox
    const { data: mailbox, error: mbErr } = await supabaseAdmin
      .from('mailboxes')
      .select('id, email, company_id')
      .eq('id', req.params.id)
      .single()

    if (mbErr || !mailbox) {
      res.status(404).json({ error: 'Mailbox not found' })
      return
    }

    // 2. Mark the mailbox as active — SES check skipped (domain is approved)
    await supabaseAdmin
      .from('mailboxes')
      .update({ ses_status: 'active' })
      .eq('id', req.params.id)

    // 3. Find all pending_mailbox_approval campaigns that use this mailbox
    const { data: linkedCampaigns } = await supabaseAdmin
      .from('campaign_mailboxes')
      .select('campaign_id')
      .eq('mailbox_id', req.params.id)

    if (!linkedCampaigns || linkedCampaigns.length === 0) {
      res.json({ mailbox, activated_campaigns: 0 })
      return
    }

    const campaignIds = linkedCampaigns.map((r: { campaign_id: string }) => r.campaign_id)

    // 4. Filter to only those with status pending_mailbox_approval
    const { data: pendingCampaigns } = await supabaseAdmin
      .from('campaigns')
      .select('id')
      .in('id', campaignIds)
      .eq('status', 'pending_mailbox_approval')

    if (!pendingCampaigns || pendingCampaigns.length === 0) {
      res.json({ mailbox, activated_campaigns: 0 })
      return
    }

    // 5. For each pending campaign, check if ALL its mailboxes are now active
    const campaignsToActivate: string[] = []

    for (const camp of pendingCampaigns) {
      const { data: campMailboxes } = await supabaseAdmin
        .from('campaign_mailboxes')
        .select('mailbox_id, mailbox:mailboxes(ses_status)')
        .eq('campaign_id', camp.id)

      const allActive = (campMailboxes ?? []).every(
        (cm: any) => cm.mailbox?.ses_status === 'active'
      )
      if (allActive) {
        campaignsToActivate.push(camp.id)
      }
    }

    // 6. Activate the qualifying campaigns and enqueue jobs for existing leads
    if (campaignsToActivate.length > 0) {
      await supabaseAdmin
        .from('campaigns')
        .update({ status: 'active' })
        .in('id', campaignsToActivate)

      for (const campId of campaignsToActivate) {
        const { data: existingLeads } = await supabaseAdmin
          .from('leads')
          .select('id')
          .eq('campaign_id', campId)
          .eq('status', 'active')

        if (existingLeads && existingLeads.length > 0) {
          const leadIds = existingLeads.map((l: { id: string }) => l.id)
          await enqueueCampaignJobs(campId, leadIds).catch((e: Error) =>
            console.error(`[Admin] Failed to enqueue jobs for campaign ${campId}:`, e.message)
          )
        }
      }
    }

    res.json({ mailbox, activated_campaigns: campaignsToActivate.length })
  } catch (err) {
    next(err)
  }
})

const mailboxLimitsSchema = z
  .object({
    daily_email_limit: z.number().int().positive(),
    weekly_email_limit: z.number().int().positive(),
  })
  .refine((d) => d.weekly_email_limit >= d.daily_email_limit, {
    message: 'Weekly limit must be greater than or equal to daily limit',
    path: ['weekly_email_limit'],
  })

/**
 * @swagger
 * /admin/mailboxes/limits:
 *   get:
 *     summary: List all mailboxes with their email limits, warmup state and current usage (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Array of mailboxes with limit config and usage stats
 */
router.get('/mailboxes/limits', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { data, error } = await supabaseAdmin
      .from('mailboxes')
      .select(`id, email, daily_email_limit, weekly_email_limit, warmup_started_at, ${MAILBOX_PAUSE_FIELDS}, company:companies(id, name)`)
      .order('created_at', { ascending: false })

    if (error) {
      res.status(400).json({ error: error.message })
      return
    }

    const todayStart = new Date()
    todayStart.setUTCHours(0, 0, 0, 0)
    const weekStart = getMondayUtcMidnight()

    const result = await Promise.all(
      (data ?? []).map(async (mb: any) => {
        const [{ count: sentToday }, { count: sentThisWeek }] = await Promise.all([
          supabaseAdmin
            .from('email_logs')
            .select('id', { count: 'exact', head: true })
            .eq('mailbox_id', mb.id)
            .eq('status', 'sent')
            .gte('sent_at', todayStart.toISOString()),
          supabaseAdmin
            .from('email_logs')
            .select('id', { count: 'exact', head: true })
            .eq('mailbox_id', mb.id)
            .eq('status', 'sent')
            .gte('sent_at', weekStart.toISOString()),
        ])

        return {
          id: mb.id,
          email: mb.email,
          company_id: (mb.company as { id: string } | null)?.id,
          company_name: (mb.company as { name: string } | null)?.name,
          daily_email_limit: mb.daily_email_limit,
          weekly_email_limit: mb.weekly_email_limit,
          warmup_started_at: mb.warmup_started_at,
          ...getWarmupStatus(mb.warmup_started_at, mb.daily_email_limit),
          sent_today: sentToday ?? 0,
          sent_this_week: sentThisWeek ?? 0,
          is_paused: mb.is_paused,
          paused_reason: mb.paused_reason,
          paused_at: mb.paused_at,
          paused_bounce_rate: mb.paused_bounce_rate,
          paused_bounced_count: mb.paused_bounced_count,
          paused_total_count: mb.paused_total_count,
          bounce_cooldown_days: mb.bounce_cooldown_days,
          resume_at: mb.resume_at,
        }
      })
    )

    res.json(result)
  } catch (err) {
    next(err)
  }
})

/**
 * @swagger
 * /admin/mailboxes/{id}/limits:
 *   patch:
 *     summary: Update email send limits for a mailbox (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [daily_email_limit, weekly_email_limit]
 *             properties:
 *               daily_email_limit: { type: integer, minimum: 1 }
 *               weekly_email_limit: { type: integer, minimum: 1 }
 *     responses:
 *       200:
 *         description: Updated mailbox limits
 *       400:
 *         description: Validation error
 *       404:
 *         description: Mailbox not found
 */
router.patch('/mailboxes/:id/limits', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(400).json({ error: 'Invalid mailbox ID' })
    return
  }

  const parsed = mailboxLimitsSchema.safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.errors })
    return
  }

  try {
    const { data, error } = await supabaseAdmin
      .from('mailboxes')
      .update({
        daily_email_limit: parsed.data.daily_email_limit,
        weekly_email_limit: parsed.data.weekly_email_limit,
      })
      .eq('id', req.params.id)
      .select('id, email, daily_email_limit, weekly_email_limit')
      .single()

    if (error || !data) {
      res.status(404).json({ error: error?.message ?? 'Mailbox not found' })
      return
    }

    res.json(data)
  } catch (err) {
    next(err)
  }
})

/**
 * @swagger
 * /admin/mailboxes/{id}/warmup:
 *   patch:
 *     summary: Mark a mailbox as already warmed up, or restart its warmup ramp (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [warmed_up]
 *             properties:
 *               warmed_up: { type: boolean }
 *     responses:
 *       200:
 *         description: Updated warmup state and number of queued emails moved earlier
 *       404:
 *         description: Mailbox not found
 */
router.patch('/mailboxes/:id/warmup', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(400).json({ error: 'Invalid mailbox ID' })
    return
  }
  const parsed = z.object({ warmed_up: z.boolean() }).safeParse(req.body)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.errors })
    return
  }

  try {
    const { data: existing } = await supabaseAdmin
      .from('mailboxes')
      .select('id')
      .eq('id', req.params.id)
      .maybeSingle()
    if (!existing) {
      res.status(404).json({ error: 'Mailbox not found' })
      return
    }

    const rescheduledJobs = await setMailboxWarmup(req.params.id as string, parsed.data.warmed_up)

    const { data } = await supabaseAdmin
      .from('mailboxes')
      .select('id, email, daily_email_limit, weekly_email_limit, warmup_started_at')
      .eq('id', req.params.id)
      .single()

    res.json({
      ...data,
      ...getWarmupStatus(data!.warmup_started_at, data!.daily_email_limit),
      rescheduled_jobs: rescheduledJobs,
    })
  } catch (err) {
    next(err)
  }
})

/**
 * @swagger
 * /admin/mailboxes/{id}/resume:
 *   patch:
 *     summary: Schedule a paused mailbox to resume after a bounce cooldown (global admin only)
 *     description: >
 *       For a mailbox paused because of a high bounce rate. cooldown_days (1, 2, 3, 4, 5 or 10;
 *       default is the mailbox's saved value, or 1) is counted from when the mailbox was blocked.
 *       That choice is saved on the mailbox. If the wait has already passed, sending restarts now.
 *       Otherwise the mailbox stays paused until then. When sending restarts, the pause is cleared,
 *       the bounce-rate check counts only emails sent from then on, queue rows marked sent
 *       without a delivery record are put back to pending, and overdue emails are spread
 *       over the send window. Follow-ups already scheduled for later keep their time.
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               cooldown_days:
 *                 type: integer
 *                 enum: [1, 2, 3, 4, 5, 10]
 *     responses:
 *       200:
 *         description: "{ id, is_paused, resume_at, bounce_cooldown_days, resumed_now, reopened_jobs, rescheduled_jobs }"
 *       400:
 *         description: Invalid mailbox ID or cooldown_days
 *       404:
 *         description: Mailbox not found or not paused
 */
router.patch('/mailboxes/:id/resume', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(400).json({ error: 'Invalid mailbox ID' })
    return
  }
  const parsed = z.object({ cooldown_days: z.number().int().optional() }).safeParse(req.body ?? {})
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid request' })
    return
  }
  if (parsed.data.cooldown_days !== undefined && !isBounceCooldownDays(parsed.data.cooldown_days)) {
    res.status(400).json({ error: 'cooldown_days must be one of 1, 2, 3, 4, 5, 10' })
    return
  }
  try {
    const result = await scheduleMailboxResume(req.params.id as string, parsed.data.cooldown_days)
    if (!result) {
      res.status(404).json({ error: 'Mailbox not found or not paused' })
      return
    }
    console.log(
      `[Admin] Mailbox ${req.params.id} scheduled to resume at ${result.resume_at} (${result.bounce_cooldown_days} day(s)) by ${req.user.email ?? req.user.id}`
    )
    res.json({ id: req.params.id, is_paused: !result.resumed_now, ...result })
  } catch (err) {
    next(err)
  }
})

// ─── Email jobs (queue history) ──────────────────────────────────────────────

const JOB_STATUSES = ['pending', 'processing', 'sent', 'failed'] as const
type JobStatus = (typeof JOB_STATUSES)[number]

const jobsQuerySchema = z.object({
  status: z.enum([...JOB_STATUSES, 'all']).default('pending'),
})

async function countQueueByStatus(campaignId?: string): Promise<Record<JobStatus, number>> {
  const counts = await Promise.all(
    JOB_STATUSES.map(async (status) => {
      let q = supabaseAdmin
        .from('email_queue')
        .select('id', { count: 'exact', head: true })
        .eq('status', status)
      if (campaignId) q = q.eq('campaign_id', campaignId)
      const { count } = await q
      return [status, count ?? 0] as const
    })
  )
  return Object.fromEntries(counts) as Record<JobStatus, number>
}

/**
 * @swagger
 * /admin/jobs:
 *   get:
 *     summary: List email jobs (queue rows grouped by campaign, sender, step and status) across all companies (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: status
 *         schema:
 *           type: string
 *           enum: [pending, processing, sent, failed, all]
 *           default: pending
 *     responses:
 *       200:
 *         description: "{ jobs: [...], counts: { pending, processing, sent, failed } }"
 */
router.get('/jobs', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  const parsed = jobsQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.errors })
    return
  }
  const { status } = parsed.data

  try {
    const [{ data, error }, counts] = await Promise.all([
      supabaseAdmin.rpc('admin_email_job_groups', {
        p_status: status === 'all' ? null : status,
        p_campaign_id: null,
        p_limit: 500,
      }),
      countQueueByStatus(),
    ])

    if (error) {
      res.status(400).json({ error: error.message })
      return
    }

    // Upcoming work first for pending/processing, most recent activity first otherwise
    const jobs = (data ?? []) as Array<{ first_scheduled_at: string; last_updated_at: string }>
    if (status === 'pending' || status === 'processing') {
      jobs.sort((a, b) => a.first_scheduled_at.localeCompare(b.first_scheduled_at))
    }

    res.json({ jobs, counts })
  } catch (err) {
    next(err)
  }
})

/**
 * @swagger
 * /admin/campaigns/{id}:
 *   get:
 *     summary: Full campaign details across any company, including queue and send stats (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Campaign with company, sequences, mailboxes, lead/email stats and job breakdown
 *       404:
 *         description: Campaign not found
 */
router.get('/campaigns/:id', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(400).json({ error: 'Invalid campaign ID' })
    return
  }
  const campaignId = req.params.id as string

  try {
    const { data: campaign, error } = await supabaseAdmin
      .from('campaigns')
      .select(`
        id, name, description, status, send_on_weekends, is_warmup, created_at,
        company:companies(id, name),
        campaign_sequences(sequence:sequences(id, name, sequence_steps(id, step_order, subject, delay_days))),
        campaign_mailboxes(mailbox:mailboxes(id, email, ses_status, is_paused, daily_email_limit, weekly_email_limit))
      `)
      .eq('id', campaignId)
      .single()

    if (error || !campaign) {
      res.status(404).json({ error: 'Campaign not found' })
      return
    }

    const LEAD_STATUSES = ['active', 'replied', 'unsubscribed', 'bounced', 'opted_out'] as const
    const LOG_STATUSES = ['sent', 'failed', 'bounced'] as const

    const countLeads = async (status: string) => {
      const { count } = await supabaseAdmin
        .from('leads')
        .select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId)
        .eq('status', status)
      return [status, count ?? 0] as const
    }
    const countLogs = async (status: string) => {
      const { count } = await supabaseAdmin
        .from('email_logs')
        .select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId)
        .eq('status', status)
      return [status, count ?? 0] as const
    }

    const [leadEntries, logEntries, repliedRes, queueCounts, jobsRes] = await Promise.all([
      Promise.all(LEAD_STATUSES.map(countLeads)),
      Promise.all(LOG_STATUSES.map(countLogs)),
      supabaseAdmin
        .from('email_logs')
        .select('id', { count: 'exact', head: true })
        .eq('campaign_id', campaignId)
        .not('reply_category', 'is', null),
      countQueueByStatus(campaignId),
      supabaseAdmin.rpc('admin_email_job_groups', {
        p_status: null,
        p_campaign_id: campaignId,
        p_limit: 500,
      }),
    ])

    const leadCounts = Object.fromEntries(leadEntries) as Record<string, number>
    const logCounts = Object.fromEntries(logEntries) as Record<string, number>
    const emailStats = {
      sent: logCounts.sent ?? 0,
      failed: logCounts.failed ?? 0,
      bounced: logCounts.bounced ?? 0,
      replied: repliedRes.count ?? 0,
    }

    const c = campaign as any
    res.json({
      id: c.id,
      name: c.name,
      description: c.description,
      status: c.status,
      send_on_weekends: c.send_on_weekends,
      is_warmup: c.is_warmup,
      created_at: c.created_at,
      company: c.company,
      sequences: (c.campaign_sequences ?? [])
        .map((cs: any) => cs.sequence)
        .filter(Boolean)
        .map((s: any) => ({
          ...s,
          sequence_steps: [...(s.sequence_steps ?? [])].sort(
            (a: any, b: any) => a.step_order - b.step_order
          ),
        })),
      mailboxes: (c.campaign_mailboxes ?? []).map((cm: any) => cm.mailbox).filter(Boolean),
      lead_counts: {
        total: Object.values(leadCounts).reduce((sum, n) => sum + n, 0),
        by_status: leadCounts,
      },
      email_stats: emailStats,
      queue_counts: queueCounts,
      jobs: jobsRes.data ?? [],
    })
  } catch (err) {
    next(err)
  }
})

const AUTH_USERS_PAGE_SIZE = 1000

async function emailConfirmedByUserId(): Promise<Map<string, boolean>> {
  const confirmed = new Map<string, boolean>()
  for (let page = 1; page <= 50; page += 1) {
    const { data, error } = await supabaseAdmin.auth.admin.listUsers({
      page,
      perPage: AUTH_USERS_PAGE_SIZE,
    })
    if (error) throw error
    for (const user of data.users) {
      confirmed.set(user.id, user.email_confirmed_at != null)
    }
    if (data.users.length < AUTH_USERS_PAGE_SIZE) return confirmed
  }
  return confirmed
}

/**
 * @swagger
 * /admin/users:
 *   get:
 *     summary: List all registered users with company membership and email confirmation (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Array of users with company count, comma-separated company names, and whether the email is confirmed
 */
router.get('/users', async (_req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const [users, memberships, companies, confirmedById] = await Promise.all([
      fetchAllRows<{ id: string; email: string; company_id: string }>((from, to) =>
        supabaseAdmin
          .from('users')
          .select('id, email, company_id')
          .order('email', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllRows<{ user_id: string; company_id: string }>((from, to) =>
        supabaseAdmin
          .from('user_companies')
          .select('user_id, company_id')
          .order('user_id', { ascending: true })
          .order('company_id', { ascending: true })
          .range(from, to)
      ),
      fetchAllRows<{ id: string; name: string }>((from, to) =>
        supabaseAdmin
          .from('companies')
          .select('id, name')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      emailConfirmedByUserId(),
    ])

    const nameById = new Map(companies.map((company) => [company.id, company.name]))
    const companyIdsByUser = new Map<string, Set<string>>()
    const addCompany = (userId: string, companyId: string | null | undefined) => {
      if (!companyId) return
      const ids = companyIdsByUser.get(userId) ?? new Set<string>()
      ids.add(companyId)
      companyIdsByUser.set(userId, ids)
    }
    for (const membership of memberships) addCompany(membership.user_id, membership.company_id)
    for (const user of users) addCompany(user.id, user.company_id)

    res.json(
      users.map((user) => {
        const companyIds = [...(companyIdsByUser.get(user.id) ?? [])]
        const companyNames = companyIds
          .map((id) => nameById.get(id))
          .filter((name): name is string => Boolean(name))
          .sort((a, b) => a.localeCompare(b, 'bg'))
        return {
          id: user.id,
          email: user.email,
          company_count: companyIds.length,
          company_names: companyNames.join(', '),
          email_confirmed: confirmedById.get(user.id) ?? false,
        }
      })
    )
  } catch (err) {
    next(err)
  }
})

/**
 * @swagger
 * /admin/users/{id}/confirm-email:
 *   patch:
 *     summary: Confirm a registered user's email so they can sign in (global admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Email confirmed
 *       404:
 *         description: User not found
 */
router.patch('/users/:id/confirm-email', async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  if (!z.string().uuid().safeParse(req.params.id).success) {
    res.status(400).json({ error: 'Invalid user ID' })
    return
  }
  const userId = req.params.id as string

  try {
    const { data: profile, error: profileErr } = await supabaseAdmin
      .from('users')
      .select('id')
      .eq('id', userId)
      .maybeSingle()
    if (profileErr) {
      res.status(400).json({ error: profileErr.message })
      return
    }
    if (!profile) {
      res.status(404).json({ error: 'User not found' })
      return
    }

    const { data, error } = await supabaseAdmin.auth.admin.updateUserById(userId, {
      email_confirm: true,
    })
    if (error || !data.user) {
      res.status(400).json({ error: error?.message ?? 'Could not confirm email' })
      return
    }

    await supabaseAdmin.from('email_verifications').delete().eq('user_id', userId)

    res.json({
      id: data.user.id,
      email_confirmed: data.user.email_confirmed_at != null,
    })
  } catch (err) {
    next(err)
  }
})

export default router
