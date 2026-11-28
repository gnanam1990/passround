-- ---- 0002_gifts
-- M05 (02-TDD.md 7.1): stock gifts with slots, eligibility checks, tickets, corporate actions, the gift approval
-- envelopes, the gift notice outbox and the vault event cursor. Every tenant table has row-level security like 0001.
-- Personal data: only country codes and booleans are stored for eligibility (never an IP), and rows are deleted 30 days
-- after their gift closes.

CREATE TABLE gifts (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  gift_id text NOT NULL CHECK (gift_id ~ '^0x[0-9a-f]{64}$'),
  gift_code text NOT NULL CHECK (gift_code ~ '^[A-Za-z0-9_-]{10,32}$'),
  sender_account text NOT NULL CHECK (sender_account ~ '^0x[0-9a-fA-F]{40}$'),
  asset text NOT NULL CHECK (asset ~ '^0x[0-9a-fA-F]{40}$'),
  asset_symbol text NOT NULL,
  amount_per_slot_raw numeric(38, 0) NOT NULL CHECK (amount_per_slot_raw > 0),
  slots smallint NOT NULL CHECK (slots BETWEEN 1 AND 50),
  not_before timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > not_before),
  audience_kind text NOT NULL CHECK (audience_kind IN ('person', 'chat', 'link')),
  audience_commitment text NOT NULL CHECK (audience_commitment ~ '^0x[0-9a-f]{64}$'),
  message text CHECK (message IS NULL OR char_length(message) <= 140),
  channel text NOT NULL CHECK (channel IN ('TELEGRAM', 'DISCORD', 'SLACK', 'LINE', 'WEB', 'LINK')),
  chat_ref text,
  salt text NOT NULL CHECK (salt ~ '^0x[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('DRAFT', 'APPROVED', 'FUNDED', 'CLOSED')),
  fund_tx text,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, gift_id),
  UNIQUE (gift_code)
);
CREATE INDEX gifts_open_idx ON gifts (status, expires_at);

CREATE TABLE gift_slots (
  tenant_id uuid NOT NULL,
  gift_id text NOT NULL,
  slot smallint NOT NULL CHECK (slot >= 0 AND slot < 50),
  state text NOT NULL CHECK (state IN ('OPEN', 'CLAIMED', 'REFUNDED_EXPIRED', 'REFUNDED_INELIGIBLE', 'CANCELLED')),
  identity_commitment text,
  recipient_account text,
  tx_hash text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, gift_id, slot),
  FOREIGN KEY (tenant_id, gift_id) REFERENCES gifts (tenant_id, gift_id)
);

CREATE TABLE eligibility_checks (
  tenant_id uuid NOT NULL,
  check_id bigint GENERATED ALWAYS AS IDENTITY,
  gift_id text NOT NULL,
  slot smallint NOT NULL,
  identity_commitment text NOT NULL,
  declared_country char(2),
  declared_adult boolean,
  signal_country char(2),
  policy_authorized boolean,
  token_paused boolean,
  result text NOT NULL CHECK (result IN ('ELIGIBLE', 'RETRY', 'INELIGIBLE_FINAL')),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, check_id),
  FOREIGN KEY (tenant_id, gift_id) REFERENCES gifts (tenant_id, gift_id)
);
CREATE INDEX eligibility_checks_identity_idx ON eligibility_checks (tenant_id, identity_commitment, created_at);

CREATE TABLE tickets (
  tenant_id uuid NOT NULL,
  nonce text NOT NULL CHECK (nonce ~ '^0x[0-9a-f]{64}$'),
  gift_id text NOT NULL,
  slot smallint NOT NULL,
  recipient_account text NOT NULL,
  identity_commitment text NOT NULL,
  valid_until timestamptz NOT NULL,
  used_tx text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, nonce),
  FOREIGN KEY (tenant_id, gift_id) REFERENCES gifts (tenant_id, gift_id)
);

CREATE TABLE gift_approvals (
  tenant_id uuid NOT NULL,
  approval_id text NOT NULL CHECK (approval_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  gift_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('FUND', 'CLAIM')),
  user_op jsonb NOT NULL,
  user_op_hash text NOT NULL CHECK (user_op_hash ~ '^0x[0-9a-f]{64}$'),
  state text NOT NULL CHECK (state IN ('PENDING', 'SUBMITTED', 'CONFIRMED', 'FAILED', 'EXPIRED')),
  tx_hash text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, approval_id),
  FOREIGN KEY (tenant_id, gift_id) REFERENCES gifts (tenant_id, gift_id)
);

CREATE TABLE gift_notices (
  tenant_id uuid NOT NULL,
  notice_id bigint GENERATED ALWAYS AS IDENTITY,
  gift_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('FUNDED', 'CLAIMED', 'REFUNDED_EXPIRED', 'REFUNDED_INELIGIBLE', 'CANCELLED',
    'CORPORATE_ACTION')),
  dedupe_key text NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'DELIVERED', 'DEAD')),
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, notice_id),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, gift_id) REFERENCES gifts (tenant_id, gift_id)
);
CREATE INDEX gift_notices_due_idx ON gift_notices (state, next_attempt_at);

-- Shared across tenants: corporate actions belong to the asset, the cursor to the chain and vault.
CREATE TABLE corporate_actions (
  asset text NOT NULL,
  action_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('ANNOUNCED', 'APPLIED')),
  multiplier_before numeric(38, 0),
  multiplier_after numeric(38, 0),
  seen_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (asset, action_id)
);

CREATE TABLE chain_cursors (
  name text PRIMARY KEY,
  chain_id bigint NOT NULL,
  contract text NOT NULL,
  next_block numeric(30, 0) NOT NULL CHECK (next_block >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gifts', 'gift_slots', 'eligibility_checks', 'tickets', 'gift_approvals', 'gift_notices']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO passround_app USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO passround_app', t);
  END LOOP;
END $$;
GRANT DELETE ON eligibility_checks TO passround_app;
-- corporate_actions and chain_cursors are shared across tenants and written only by the workers' admin connection,
-- so the tenant role gets no access to them.
