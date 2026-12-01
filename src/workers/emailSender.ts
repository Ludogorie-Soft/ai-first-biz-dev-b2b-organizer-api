import { SendEmailCommand, SendRawEmailCommand } from '@aws-sdk/client-ses'
import MailComposer from 'nodemailer/lib/mail-composer'
import { sesClient } from '../config/ses'
import { supabaseAdmin } from '../config/supabase'
import { mergeVars } from '../utils/mergeVars'
import { looksLikeHtml } from '../utils/emailHtml'
import { appendToStyledEmail, styledHtmlToText } from '../utils/emailTemplate'
import { ATTACHMENT_BUCKET } from '../utils/attachments'
import { getDailyLimit, delayMsForNextStep, msUntilNextDaySendWindow } from '../utils/warmup'
import { ensureUnsubscribeToken } from '../utils/unsubscribeTokens'
import { checkAndCompleteCampaign } from '../utils/campaignCompletion'
import { isHeldForFriendlyWarmup } from '../utils/friendlyWarmup'
import { resumeDueMailboxes } from '../utils/mailboxPause'
import {
  EmailQueueRow,
  claimJobs,
  markJobSent,
  rescheduleJob,
  releaseJob,
  deleteJob,
  failJobWithRetry,
  enqueueJob,
  resetStuckJobs,
} from '../queues/dbEmailQueue'

const POLL_INTERVAL_MS = 30_000
const BATCH_SIZE = 5
const MAX_ATTEMPTS = 3

interface StepAttachmentRow {
  id: string
  file_name: string
  content_type: string
  size_bytes: number
  storage_path: string
}

interface DownloadedAttachment {
  filename: string
  contentType: string
  content: Buffer
}

async function loadStepAttachments(stepId: string): Promise<DownloadedAttachment[]> {
  const { data: rows, error } = await supabaseAdmin
    .from('sequence_step_attachments')
    .select('id, file_name, content_type, size_bytes, storage_path')
    .eq('step_id', stepId)
  if (error) throw new Error(`Failed to load attachments: ${error.message}`)
  if (!rows || rows.length === 0) return []

  const files: DownloadedAttachment[] = []
  for (const row of rows as StepAttachmentRow[]) {
    const { data, error: downloadError } = await supabaseAdmin.storage
      .from(ATTACHMENT_BUCKET)
      .download(row.storage_path)
    if (downloadError || !data) {
      throw new Error(`Failed to download attachment ${row.file_name}: ${downloadError?.message || 'missing'}`)
    }
    const buffer = Buffer.from(await data.arrayBuffer())
    files.push({
      filename: row.file_name,
      contentType: row.content_type,
      content: buffer,
    })
  }
  return files
}

async function sendWithAttachments(params: {
  from: string
  to: string
  subject: string
  html: string
  listUnsubscribeUrl: string
  attachments: DownloadedAttachment[]
}): Promise<void> {
  const mail = new MailComposer({
    from: params.from,
    replyTo: params.from,
    to: params.to,
    subject: params.subject,
    html: params.html,
    attachments: params.attachments.map((a) => ({
      filename: a.filename,
      content: a.content,
      contentType: a.contentType,
    })),
    headers: {
      'List-Unsubscribe': `<${params.listUnsubscribeUrl}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  })

  const rawMessage = await mail.compile().build()

  await sesClient.send(
    new SendRawEmailCommand({
      Source: params.from,
      Destinations: [params.to],
      RawMessage: { Data: rawMessage },
    })
  )
}

async function processEmailJob(job: EmailQueueRow): Promise<void> {
  const campaignId    = job.campaign_id
  const sequenceId    = job.sequence_id
  const stepId        = job.step_id
  const leadId        = job.lead_id
  const mailboxId     = job.mailbox_id
  const sendOnWeekends = job.send_on_weekends

  // Campaign must still exist and be active. claimJobs already filters on this;
  // re-check here in case the campaign was paused/deleted after the job was claimed.
  const { data: campaign } = await supabaseAdmin
    .from('campaigns')
    .select('status')
    .eq('id', campaignId)
    .maybeSingle()
  if (!campaign) {
    console.log(`[EmailSender] Campaign ${campaignId} no longer exists — deleting job ${job.id}`)
    await deleteJob(job.id)
    return
  }
  const campaignStatus = (campaign as { status: string }).status
  if (campaignStatus !== 'active') {
    console.log(`[EmailSender] Campaign ${campaignId} is ${campaignStatus} — job ${job.id} held until it is active`)
    await releaseJob(job.id)
    return
  }

  // Fetch lead — check if still eligible to receive emails
  const { data: lead } = await supabaseAdmin
    .from('leads')
    .select('*')
    .eq('id', leadId)
    .single()
  if (
    !lead ||
    ['replied', 'opted_out', 'unsubscribed', 'bounced'].includes(
      (lead as { status: string }).status
    )
  ) {
    // Delete rather than mark sent: nothing was sent, and the queue's
    // "sent" count should only include emails that actually went out.
    console.log(
      `[EmailSender] Skipping lead ${leadId} — status: ${(lead as { status: string } | null)?.status} — deleting job ${job.id}`
    )
    await deleteJob(job.id)
    return
  }

  // Idempotency guard — skip only when this lead has a real sent log for this step.
  // A count of "something was sent" is not enough: closing the job without that
  // row leaves the lead unsent and the queue unwilling to try again.
  if (!leadId || !stepId) throw new Error(`Job ${job.id} is missing lead or step`)
  const { data: alreadySent, error: alreadySentError } = await supabaseAdmin
    .from('email_logs')
    .select('id')
    .eq('lead_id', leadId)
    .eq('step_id', stepId)
    .eq('status', 'sent')
    .limit(1)
    .maybeSingle()
  if (alreadySentError) throw new Error(`Failed to check existing send for lead ${leadId}: ${alreadySentError.message}`)
  if (alreadySent) {
    console.log(`[EmailSender] Step ${stepId} already sent to lead ${leadId} — skipping duplicate job`)
    await markJobSent(job.id)
    return
  }

  // Fetch sequence step
  const { data: step } = await supabaseAdmin
    .from('sequence_steps')
    .select('*, sequences(id, include_signature)')
    .eq('id', stepId)
    .single()
  if (!step) throw new Error(`Step ${stepId} not found`)

  // Fetch mailbox — check pause status and warmup date
  const { data: mailbox } = await supabaseAdmin
    .from('mailboxes')
    .select('*')
    .eq('id', mailboxId)
    .single()
  if (!mailbox) throw new Error(`Mailbox ${mailboxId} not found`)

  if ((mailbox as { is_paused: boolean }).is_paused) {
    // Hold, don't drop: claimJobs skips paused mailboxes, so the job waits
    // until the mailbox is unpaused. Only hit when the pause happened after
    // the job was claimed.
    console.warn(`[EmailSender] Mailbox ${mailboxId} is paused — job ${job.id} held until it is unpaused`)
    await releaseJob(job.id)
    return
  }

  const mailboxTyped = mailbox as {
    warmup_started_at: string
    daily_email_limit: number
    weekly_email_limit: number
    is_paused: boolean
    email: string
    signature: string | null
    friendly_warmup_pending: boolean
  }

  // Normal campaigns wait until the mailbox has finished its friendly-contacts warmup
  if (mailboxTyped.friendly_warmup_pending && (await isHeldForFriendlyWarmup(campaignId))) {
    await rescheduleJob(job.id, msUntilNextDaySendWindow(sendOnWeekends))
    console.log(`[EmailSender] Mailbox ${mailboxId} is awaiting friendly warmup, job ${job.id} rescheduled`)
    return
  }

  const includeSignature =
    (step as { sequences?: { include_signature?: boolean } | null }).sequences?.include_signature !== false

  // Runtime daily limit check
  const todayStart = new Date()
  todayStart.setUTCHours(0, 0, 0, 0)
  const { count: sentToday } = await supabaseAdmin
    .from('email_logs')
    .select('id', { count: 'exact', head: true })
    .eq('mailbox_id', mailboxId)
    .eq('status', 'sent')
    .gte('sent_at', todayStart.toISOString())

  const dailyLimit = getDailyLimit(
    mailboxTyped.warmup_started_at ? new Date(mailboxTyped.warmup_started_at) : null,
    mailboxTyped.daily_email_limit
  )
  if ((sentToday ?? 0) >= dailyLimit) {
    const delay = msUntilNextDaySendWindow(sendOnWeekends)
    await rescheduleJob(job.id, delay)
    console.log(`[EmailSender] Mailbox ${mailboxId} hit daily limit (${dailyLimit}) — rescheduled for next send window`)
    return
  }

  // Weekly limit check
  const weekStart = new Date()
  weekStart.setUTCHours(0, 0, 0, 0)
  weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7))
  const { count: sentThisWeek } = await supabaseAdmin
    .from('email_logs')
    .select('id', { count: 'exact', head: true })
    .eq('mailbox_id', mailboxId)
    .eq('status', 'sent')
    .gte('sent_at', weekStart.toISOString())

  if ((sentThisWeek ?? 0) >= mailboxTyped.weekly_email_limit) {
    const nextMonday = new Date(weekStart)
    nextMonday.setUTCDate(nextMonday.getUTCDate() + 7)
    nextMonday.setUTCHours(9, 0, 0, 0)
    const delay = nextMonday.getTime() - Date.now()
    await rescheduleJob(job.id, delay)
    console.log(`[EmailSender] Mailbox ${mailboxId} hit weekly limit (${mailboxTyped.weekly_email_limit}) — rescheduled for next Monday`)
    return
  }

  // Merge template variables
  const subject = mergeVars(
    (step as { subject: string }).subject,
    lead as { first_name: string | null; last_name: string | null; email: string; company_name: string | null; position: string | null }
  )
  const body = mergeVars(
    (step as { body: string }).body,
    lead as { first_name: string | null; last_name: string | null; email: string; company_name: string | null; position: string | null },
    { html: true }
  )

  // Rich-text steps already store HTML; legacy plain-text steps still need conversion
  const htmlBody = looksLikeHtml(body)
    ? body
    : body
        .split(/\n\n+/)
        .map(para => `<p>${para.replace(/\n/g, '<br>')}</p>`)
        .join('\n')

  const mailboxEmail = mailboxTyped.email

  const tokenRecord = await ensureUnsubscribeToken(
    leadId,
    (lead as { company_id: string }).company_id
  )

  console.log(`[EmailSender] unsubscribe tokenRecord for lead ${leadId}:`, tokenRecord.token)

  const unsubscribeUrl = `${process.env.FRONTEND_URL}/unsubscribe?token=${tokenRecord.token}`
  const unsubscribeBlock =
    `\n<p style="margin-top:32px;font-size:11px;color:#94a3b8;text-align:center">` +
    `You received this email because you are on our outreach list. ` +
    `<a href="${unsubscribeUrl}" style="color:#94a3b8">Unsubscribe</a></p>`

  const apiUnsubscribeUrl = `${process.env.API_URL}/api/unsubscribe?token=${tokenRecord.token}`

  const leadFields = lead as {
    first_name: string | null
    last_name: string | null
    email: string
    company_name: string | null
    position: string | null
  }

  let signatureHtml = ''
  if (includeSignature && mailboxTyped.signature?.trim()) {
    const mergedSignature = mergeVars(mailboxTyped.signature, leadFields, { html: true })
    signatureHtml = looksLikeHtml(mergedSignature)
      ? `\n<div style="margin-top:24px">${mergedSignature}</div>`
      : `\n<div style="margin-top:24px">${mergedSignature
          .split(/\n\n+/)
          .map((para) => `<p>${para.replace(/\n/g, '<br>')}</p>`)
          .join('\n')}</div>`
  }

  const stepTemplate = step as { use_template?: boolean; styled_html?: string | null }
  const styledSource = stepTemplate.use_template ? stepTemplate.styled_html : null
  const styledHtml = styledSource ? mergeVars(styledSource, leadFields, { html: true }) : null

  const emailHtml = styledHtml
    ? appendToStyledEmail(styledHtml, signatureHtml + unsubscribeBlock)
    : htmlBody + signatureHtml + unsubscribeBlock

  console.log(
    `[EmailSender pid=${process.pid}] Prepared email HTML for job ${job.id}, lead ${leadId}: ` +
    `containsUnsubscribe=${emailHtml.includes(unsubscribeUrl)} length=${emailHtml.length}`
  )

  if (!emailHtml.includes(unsubscribeUrl)) {
    throw new Error(`Unsubscribe link missing from rendered HTML for lead ${leadId}`)
  }

  const attachments = await loadStepAttachments(stepId)

  const primaryEmail = (lead as { email: string }).email
  const officeEmailRaw = (lead as { office_email?: string | null }).office_email?.trim() || null
  const officeEmail = officeEmailRaw && officeEmailRaw.toLowerCase() !== primaryEmail.trim().toLowerCase()
    ? officeEmailRaw
    : null

  const sendSingleEmail = async (toAddress: string) => {
    if (attachments.length > 0) {
      await sendWithAttachments({
        from: mailboxEmail,
        to: toAddress,
        subject,
        html: emailHtml,
        listUnsubscribeUrl: apiUnsubscribeUrl,
        attachments,
      })
    } else {
      await sesClient.send(
        new SendEmailCommand({
          Source: mailboxEmail,
          ReplyToAddresses: [mailboxEmail],
          Destination: { ToAddresses: [toAddress] },
          Message: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: { Html: { Data: emailHtml, Charset: 'UTF-8' } },
          },
          ...({
            Headers: [
              { Name: 'List-Unsubscribe', Value: `<${apiUnsubscribeUrl}>` },
              { Name: 'List-Unsubscribe-Post', Value: 'List-Unsubscribe=One-Click' },
            ],
          } as Record<string, unknown>),
        })
      )
    }
    await supabaseAdmin.from('email_logs').insert({
      campaign_id: campaignId,
      sequence_id: sequenceId,
      step_id: stepId,
      lead_id: leadId,
      mailbox_id: mailboxId,
      status: 'sent',
      sent_subject: subject,
      sent_body: styledHtml ? styledHtmlToText(styledHtml) : body,
      sent_at: new Date().toISOString(),
      recipient_email: toAddress,
    })
  }

  // Send to primary email
  await sendSingleEmail(primaryEmail)

  // Send a separate email to office_email when it differs from the primary
  if (officeEmail) {
    console.log(`[EmailSender] Job ${job.id} — also sending to office email ${officeEmail}`)
    await sendSingleEmail(officeEmail)
  }

  await markJobSent(job.id)

  // Schedule the next sequence step if one exists
  const { data: nextStep } = await supabaseAdmin
    .from('sequence_steps')
    .select('id, delay_days, step_order')
    .eq('sequence_id', sequenceId)
    .gt('step_order', (step as { step_order: number }).step_order)
    .order('step_order')
    .limit(1)
    .maybeSingle()

  if (nextStep) {
    const delayMs = delayMsForNextStep(
      (nextStep as { delay_days: number }).delay_days || 1,
      sendOnWeekends
    )
    await enqueueJob(
      `send-${leadId}-${sequenceId}-next`,
      {
        campaignId,
        sequenceId,
        stepId: (nextStep as { id: string }).id,
        leadId,
        mailboxId,
        sendOnWeekends,
      },
      delayMs
    )
  }

  await checkAndCompleteCampaign(campaignId)
}

async function processEmailQueue(): Promise<void> {
  try {
    const resumed = await resumeDueMailboxes()
    if (resumed > 0) {
      console.log(`[EmailSender] Resumed ${resumed} mailbox(es) after the bounce cooldown`)
    }
  } catch (err) {
    console.error('[EmailSender] resumeDueMailboxes error:', err)
  }

  try {
    await resetStuckJobs()
  } catch (err) {
    console.error('[EmailSender] resetStuckJobs error:', err)
  }

  let jobs: EmailQueueRow[]
  try {
    jobs = await claimJobs(BATCH_SIZE)
  } catch (err) {
    console.error('[EmailSender] claimJobs error:', err)
    return
  }

  if (jobs.length === 0) return

  await Promise.allSettled(
    jobs.map(async (job) => {
      try {
        await processEmailJob(job)
        console.log(`[EmailSender] Job ${job.id} completed`)
      } catch (err) {
        const error = err as Error
        console.error(`[EmailSender] Job ${job.id} failed (attempt ${job.attempts + 1}/${MAX_ATTEMPTS}):`, error.message)
        await failJobWithRetry(job, error, MAX_ATTEMPTS)
        // Write to email_logs only when all retries are exhausted
        if (job.attempts + 1 >= MAX_ATTEMPTS) {
          await supabaseAdmin
            .from('email_logs')
            .insert({
              campaign_id: job.campaign_id,
              sequence_id: job.sequence_id,
              step_id: job.step_id,
              lead_id: job.lead_id,
              mailbox_id: job.mailbox_id,
              status: 'failed',
              sent_at: new Date().toISOString(),
              error_message: error.message,
            })
            .then(() => {}, () => {})
        }
      }
    })
  )
}

export function startEmailSender(): ReturnType<typeof setInterval> {
  console.log(`[EmailSender] Starting DB-backed email queue poller (interval=${POLL_INTERVAL_MS}ms, batch=${BATCH_SIZE})`)
  void processEmailQueue()
  return setInterval(() => void processEmailQueue(), POLL_INTERVAL_MS)
}
