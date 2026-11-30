-- ============================================================
-- Migration 028: Wait before a bounce-paused mailbox sends again
--
-- bounce_cooldown_days: per-mailbox default chosen by a global admin
-- when they restore a mailbox paused for a high bounce rate.
-- Allowed values: 1, 2, 3, 4, 5, 10. Default 1.
--
-- resume_at: when sending should restart. The mailbox stays paused
-- until a worker reaches this time, then the pause is cleared.
-- ============================================================

ALTER TABLE mailboxes
  ADD COLUMN IF NOT EXISTS bounce_cooldown_days INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS resume_at             TIMESTAMPTZ;

ALTER TABLE mailboxes
  DROP CONSTRAINT IF EXISTS mailboxes_bounce_cooldown_days_check;

ALTER TABLE mailboxes
  ADD CONSTRAINT mailboxes_bounce_cooldown_days_check
  CHECK (bounce_cooldown_days IN (1, 2, 3, 4, 5, 10));
