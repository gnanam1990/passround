-- ---- 0005_web_hardening
-- Security hardening of the M07b web pages: single-use setup links and sign-in challenges (a nonce row is taken once,
-- atomically), and server-side web sessions that sign-out and a passkey re-link can revoke.

CREATE TABLE gift_web_nonces (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  purpose text NOT NULL CHECK (purpose IN ('link', 'signin')),
  nonce text NOT NULL CHECK (nonce ~ '^[0-9a-f]{16,64}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, purpose, nonce)
);
CREATE INDEX gift_web_nonces_expiry_idx ON gift_web_nonces (expires_at);

CREATE TABLE gift_web_sessions (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  session_id text NOT NULL CHECK (session_id ~ '^[0-9a-f]{32}$'),
  channel text NOT NULL CHECK (channel IN ('telegram', 'discord', 'slack', 'line', 'web')),
  platform_user_id text NOT NULL CHECK (char_length(platform_user_id) BETWEEN 1 AND 128),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id)
);
CREATE INDEX gift_web_sessions_user_idx ON gift_web_sessions (tenant_id, channel, platform_user_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gift_web_nonces', 'gift_web_sessions']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO passround_app USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO passround_app', t);
  END LOOP;
END $$;
