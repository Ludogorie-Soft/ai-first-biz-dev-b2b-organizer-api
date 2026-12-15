-- Short-lived tokens for the password-reset email link.
-- Tokens expire after 1 hour. Previous tokens for a user are deleted when a new one is issued.

CREATE TABLE password_resets (
  id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token      UUID        NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT now() + interval '1 hour',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX password_resets_token_idx ON password_resets(token);
CREATE INDEX password_resets_user_id_idx ON password_resets(user_id);

-- No policies: only the service role (which bypasses RLS) can read or write tokens.
ALTER TABLE password_resets ENABLE ROW LEVEL SECURITY;
