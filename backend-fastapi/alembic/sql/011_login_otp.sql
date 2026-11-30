-- Two-step sign-in: a one-time code emailed after the password is accepted (enabled in Platform admin > System configuration).
-- Only hashes are stored; a challenge is single-use, expires and allows a limited number of wrong guesses.
CREATE TABLE login_otps (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  challenge_hash  text NOT NULL UNIQUE,          -- sha256 of the challenge token the browser holds
  code_hash       text NOT NULL,                 -- sha256(challenge || ':' || code); the 6-digit code itself is never stored
  attempts        int  NOT NULL DEFAULT 0,
  resend_count    int  NOT NULL DEFAULT 0,
  ip              text,
  expires_at      timestamptz NOT NULL,
  sent_at         timestamptz NOT NULL DEFAULT now(),
  consumed_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_login_otps_user ON login_otps(user_id, created_at DESC);
