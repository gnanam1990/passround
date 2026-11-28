-- Passround schema: the lifted migration history 0001-0043, squashed into one migration in M00.
-- Each part below is one original migration, applied in order. M05 adds the gift tables on top.

-- ---- 0001_baseline
-- M00 baseline: repository metadata only. Product tables arrive in M01+.
CREATE TABLE passround_meta (
  key text PRIMARY KEY,
  value text NOT NULL
);
INSERT INTO passround_meta (key, value) VALUES ('schema_family', 'passround-v2');

-- ---- 0002_intent_core
-- M01: canonical intent journal, tenant isolation, encrypted identities, outbox hooks.
-- Structural guarantees enforced by the database itself (not only by application code):
--   * tenant row-level security for the runtime role passround_app (INV-08)
--   * append-only history tables (INV-12)
--   * immutable intent identity columns and guarded, event-backed state transitions
--   * uniqueness for tenant/adapter/source-event, tenant/operation-digest, attempt generation (INV-01)

DO $$ BEGIN
  CREATE ROLE passround_app NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; -- concurrent creators race on pg_authid
END $$;

CREATE FUNCTION passround_current_tenant() RETURNS uuid
LANGUAGE sql STABLE AS $$
  SELECT nullif(current_setting('passround.tenant_id', true), '')::uuid
$$;

CREATE FUNCTION passround_forbid_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'append-only table %: % is not permitted', TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END $$;

-- ---------------------------------------------------------------- tenants
CREATE TABLE tenants (
  tenant_id uuid PRIMARY KEY,
  tenant_commitment bytea NOT NULL UNIQUE CHECK (octet_length(tenant_commitment) = 32),
  display_name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE adapter_accounts (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  adapter_account_id uuid NOT NULL UNIQUE,
  channel text NOT NULL CHECK (channel IN ('TELEGRAM', 'IMESSAGE')),
  adapter_account_commitment bytea NOT NULL CHECK (octet_length(adapter_account_commitment) = 32),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, adapter_account_id)
);

-- ------------------------------------------------- encrypted identity store
-- Raw channel identifiers are stored only here, AES-256-GCM encrypted with a tenant-scoped
-- data key. Rows may be crypto-shredded (deleted) by lifecycle jobs; digests elsewhere remain.
CREATE TABLE encrypted_identities (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  identity_id bigint GENERATED ALWAYS AS IDENTITY,
  kind text NOT NULL CHECK (kind IN ('CONVERSATION', 'SOURCE_MESSAGE', 'SENDER', 'RECIPIENT_ALIAS', 'DELIVERY_TARGET')),
  subject_digest bytea NOT NULL CHECK (octet_length(subject_digest) = 32),
  key_version integer NOT NULL,
  nonce bytea NOT NULL,
  ciphertext bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, identity_id),
  UNIQUE (tenant_id, kind, subject_digest)
);

-- ------------------------------------------------------- recipient mappings
CREATE TABLE recipients (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  mapping_id uuid NOT NULL,
  channel_code bytea NOT NULL CHECK (channel_code IN ('\x54473031'::bytea, '\x494d3031'::bytea)),
  alias_lookup_digest bytea NOT NULL CHECK (octet_length(alias_lookup_digest) = 32),
  recipient_commitment bytea NOT NULL CHECK (octet_length(recipient_commitment) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mapping_id),
  UNIQUE (tenant_id, alias_lookup_digest),
  UNIQUE (tenant_id, recipient_commitment)
);

-- Immutable version history; the current mapping is the highest version.
CREATE TABLE recipient_mapping_versions (
  tenant_id uuid NOT NULL,
  mapping_id uuid NOT NULL,
  version bigint NOT NULL CHECK (version >= 1),
  status text NOT NULL CHECK (status IN ('UNLINKED', 'ACTIVE', 'REVOKED')),
  wallet bytea NULL CHECK (wallet IS NULL OR octet_length(wallet) = 20),
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, mapping_id, version),
  FOREIGN KEY (tenant_id, mapping_id) REFERENCES recipients (tenant_id, mapping_id),
  CHECK ((status = 'ACTIVE') = (wallet IS NOT NULL))
);
CREATE TRIGGER recipient_mapping_versions_append_only
  BEFORE UPDATE OR DELETE ON recipient_mapping_versions
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- ----------------------------------------------------------- channel events
CREATE TABLE channel_events (
  tenant_id uuid NOT NULL,
  adapter_account_id uuid NOT NULL,
  source_event_id_hash bytea NOT NULL CHECK (octet_length(source_event_id_hash) = 32),
  command text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('INTENT_CREATED', 'REJECTED_INPUT', 'UNLINKED_RECIPIENT')),
  outcome_detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  intent_id bytea NULL,
  delivery_target_id bigint NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, adapter_account_id, source_event_id_hash),
  FOREIGN KEY (tenant_id, adapter_account_id) REFERENCES adapter_accounts (tenant_id, adapter_account_id)
);
CREATE TRIGGER channel_events_append_only
  BEFORE UPDATE OR DELETE ON channel_events
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- Every inbound delivery, including duplicates, is retained as an observation.
CREATE TABLE channel_event_observations (
  tenant_id uuid NOT NULL,
  observation_id bigint GENERATED ALWAYS AS IDENTITY,
  adapter_account_id uuid NOT NULL,
  source_event_id_hash bytea NOT NULL,
  duplicate boolean NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, observation_id),
  FOREIGN KEY (tenant_id, adapter_account_id, source_event_id_hash)
    REFERENCES channel_events (tenant_id, adapter_account_id, source_event_id_hash)
);
CREATE TRIGGER channel_event_observations_append_only
  BEFORE UPDATE OR DELETE ON channel_event_observations
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- ---------------------------------------------------------- payment intents
CREATE TABLE intent_state_transitions (
  from_state text NOT NULL,
  to_state text NOT NULL,
  PRIMARY KEY (from_state, to_state)
);
INSERT INTO intent_state_transitions (from_state, to_state) VALUES
  ('DRAFT', 'APPROVAL_REQUIRED'), ('DRAFT', 'REJECTED'),
  ('APPROVAL_REQUIRED', 'AUTHORIZED'), ('APPROVAL_REQUIRED', 'REJECTED'), ('APPROVAL_REQUIRED', 'EXPIRED'),
  ('AUTHORIZED', 'SUBMITTING'), ('AUTHORIZED', 'REJECTED'), ('AUTHORIZED', 'EXPIRED'),
  ('SUBMITTING', 'SUBMITTED'), ('SUBMITTING', 'FAILED'), ('SUBMITTING', 'UNKNOWN'),
  ('SUBMITTED', 'CONFIRMED'), ('SUBMITTED', 'CLAIMABLE'), ('SUBMITTED', 'REVERTED'), ('SUBMITTED', 'UNKNOWN'),
  ('CLAIMABLE', 'CLAIMED'), ('CLAIMABLE', 'CANCELLED'), ('CLAIMABLE', 'REFUNDABLE'),
  ('REFUNDABLE', 'REFUNDED'),
  ('UNKNOWN', 'SUBMITTED'), ('UNKNOWN', 'CONFIRMED'), ('UNKNOWN', 'CLAIMABLE'),
  ('UNKNOWN', 'REVERTED'), ('UNKNOWN', 'FAILED');

CREATE TABLE payment_intents (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  intent_id bytea NOT NULL CHECK (octet_length(intent_id) = 32),
  operation_digest bytea NOT NULL,
  schema_version integer NOT NULL CHECK (schema_version = 1),
  mode smallint NOT NULL CHECK (mode IN (0, 1)),
  channel text NOT NULL CHECK (channel IN ('TELEGRAM', 'IMESSAGE')),
  channel_code bytea NOT NULL CHECK (channel_code IN ('\x54473031'::bytea, '\x494d3031'::bytea)),
  adapter_account_id uuid NOT NULL,
  tenant_commitment bytea NOT NULL,
  adapter_account_commitment bytea NOT NULL,
  conversation_hash bytea NOT NULL,
  source_message_id_hash bytea NOT NULL,
  source_event_id_hash bytea NOT NULL,
  sender_platform_id_hash bytea NOT NULL,
  sender_wallet bytea NOT NULL CHECK (octet_length(sender_wallet) = 20),
  recipient_commitment bytea NOT NULL,
  recipient_mapping_id uuid NOT NULL,
  recipient_mapping_version bigint NOT NULL CHECK (recipient_mapping_version >= 1),
  recipient_wallet bytea NOT NULL CHECK (octet_length(recipient_wallet) = 20),
  asset bytea NOT NULL CHECK (octet_length(asset) = 20),
  amount_minor numeric(29, 0) NOT NULL CHECK (amount_minor > 0 AND amount_minor < 79228162514264337593543950336),
  purpose_digest bytea NOT NULL,
  chain_id numeric(78, 0) NOT NULL CHECK (chain_id > 0),
  vault bytea NOT NULL CHECK (octet_length(vault) = 20),
  binding_registry bytea NOT NULL CHECK (octet_length(binding_registry) = 20),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 32),
  expires_at_unix bigint NOT NULL CHECK (expires_at_unix > 0),
  policy_digest bytea NOT NULL,
  semantic_fingerprint bytea NOT NULL,
  possible_duplicate_of bytea NULL,
  supersedes_intent_id bytea NULL,
  provenance text NOT NULL CHECK (provenance IN ('EXPLICIT_COMMAND', 'MODEL_PREFILL')),
  state text NOT NULL,
  row_version integer NOT NULL,
  signed_user_operation_hash bytea NULL,
  settlement_tx_hash bytea NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, intent_id),
  UNIQUE (tenant_id, operation_digest),
  CHECK (intent_id = operation_digest),
  FOREIGN KEY (tenant_id, adapter_account_id) REFERENCES adapter_accounts (tenant_id, adapter_account_id),
  FOREIGN KEY (tenant_id, recipient_mapping_id) REFERENCES recipients (tenant_id, mapping_id),
  FOREIGN KEY (tenant_id, recipient_mapping_id, recipient_mapping_version)
    REFERENCES recipient_mapping_versions (tenant_id, mapping_id, version)
);
CREATE INDEX payment_intents_state_idx ON payment_intents (tenant_id, state);
CREATE INDEX payment_intents_fingerprint_idx ON payment_intents (tenant_id, semantic_fingerprint);

ALTER TABLE channel_events
  ADD FOREIGN KEY (tenant_id, intent_id) REFERENCES payment_intents (tenant_id, intent_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE intent_events (
  tenant_id uuid NOT NULL,
  intent_id bytea NOT NULL,
  event_sequence integer NOT NULL CHECK (event_sequence >= 1),
  event_type text NOT NULL,
  from_state text NULL,
  to_state text NOT NULL,
  reason_code text NULL,
  actor text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, intent_id, event_sequence),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES payment_intents (tenant_id, intent_id) DEFERRABLE INITIALLY DEFERRED
);
CREATE TRIGGER intent_events_append_only
  BEFORE UPDATE OR DELETE ON intent_events
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- Identity columns are immutable; state may change only along an allowed edge, one version at a time.
CREATE FUNCTION payment_intents_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_intents rows are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.tenant_id, NEW.intent_id, NEW.operation_digest, NEW.schema_version, NEW.mode, NEW.channel, NEW.channel_code,
      NEW.adapter_account_id, NEW.tenant_commitment, NEW.adapter_account_commitment, NEW.conversation_hash,
      NEW.source_message_id_hash, NEW.source_event_id_hash, NEW.sender_platform_id_hash, NEW.sender_wallet,
      NEW.recipient_commitment, NEW.recipient_mapping_id, NEW.recipient_mapping_version, NEW.recipient_wallet,
      NEW.asset, NEW.amount_minor, NEW.purpose_digest, NEW.chain_id, NEW.vault, NEW.binding_registry, NEW.nonce,
      NEW.expires_at_unix, NEW.policy_digest, NEW.semantic_fingerprint, NEW.provenance, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.intent_id, OLD.operation_digest, OLD.schema_version, OLD.mode, OLD.channel, OLD.channel_code,
      OLD.adapter_account_id, OLD.tenant_commitment, OLD.adapter_account_commitment, OLD.conversation_hash,
      OLD.source_message_id_hash, OLD.source_event_id_hash, OLD.sender_platform_id_hash, OLD.sender_wallet,
      OLD.recipient_commitment, OLD.recipient_mapping_id, OLD.recipient_mapping_version, OLD.recipient_wallet,
      OLD.asset, OLD.amount_minor, OLD.purpose_digest, OLD.chain_id, OLD.vault, OLD.binding_registry, OLD.nonce,
      OLD.expires_at_unix, OLD.policy_digest, OLD.semantic_fingerprint, OLD.provenance, OLD.created_at) THEN
    RAISE EXCEPTION 'payment_intents identity columns are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.possible_duplicate_of IS DISTINCT FROM NEW.possible_duplicate_of
     OR OLD.supersedes_intent_id IS DISTINCT FROM NEW.supersedes_intent_id THEN
    RAISE EXCEPTION 'payment_intents lineage columns are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.signed_user_operation_hash IS NOT NULL AND NEW.signed_user_operation_hash IS DISTINCT FROM OLD.signed_user_operation_hash THEN
    RAISE EXCEPTION 'signed UserOperation hash is write-once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.settlement_tx_hash IS NOT NULL AND NEW.settlement_tx_hash IS DISTINCT FROM OLD.settlement_tx_hash THEN
    RAISE EXCEPTION 'settlement tx hash is write-once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.row_version <> OLD.row_version + 1 THEN
    RAISE EXCEPTION 'row_version must advance by exactly one' USING ERRCODE = 'serialization_failure';
  END IF;
  IF NEW.state <> OLD.state AND NOT EXISTS (
    SELECT 1 FROM intent_state_transitions t WHERE t.from_state = OLD.state AND t.to_state = NEW.state
  ) THEN
    RAISE EXCEPTION 'illegal intent transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER payment_intents_guard
  BEFORE UPDATE OR DELETE ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION payment_intents_guard();

-- At commit, every intent row version must be backed by the event that produced it.
CREATE FUNCTION payment_intents_event_backed() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM intent_events e
    WHERE e.tenant_id = NEW.tenant_id AND e.intent_id = NEW.intent_id
      AND e.event_sequence = NEW.row_version AND e.to_state = NEW.state
  ) THEN
    RAISE EXCEPTION 'intent % version % has no backing event', encode(NEW.intent_id, 'hex'), NEW.row_version
      USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER payment_intents_event_backed
  AFTER INSERT OR UPDATE ON payment_intents
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION payment_intents_event_backed();

-- ------------------------------------------------------- submission attempts
CREATE TABLE submission_attempts (
  tenant_id uuid NOT NULL,
  intent_id bytea NOT NULL,
  submission_generation integer NOT NULL CHECK (submission_generation >= 1),
  fencing_token bigint NOT NULL,
  worker_id text NOT NULL,
  user_operation_hash bytea NULL,
  tx_hash bytea NULL,
  result_class text NOT NULL DEFAULT 'IN_FLIGHT'
    CHECK (result_class IN ('IN_FLIGHT', 'SUBMITTED', 'DEFINITE_FAILURE', 'UNKNOWN', 'CONFIRMED', 'REVERTED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, intent_id, submission_generation),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES payment_intents (tenant_id, intent_id)
);

-- --------------------------------------------------------------- outbox hook
CREATE TABLE outbox_messages (
  tenant_id uuid NOT NULL,
  outbox_id bigint GENERATED ALWAYS AS IDENTITY,
  intent_id bytea NOT NULL,
  event_sequence integer NOT NULL,
  channel text NOT NULL CHECK (channel IN ('TELEGRAM', 'IMESSAGE')),
  adapter_account_id uuid NOT NULL,
  delivery_target_id bigint NULL,
  dedupe_key text NOT NULL,
  payload jsonb NOT NULL,
  state text NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING', 'IN_FLIGHT', 'ACCEPTED', 'DELIVERED', 'FAILED', 'UNKNOWN', 'DEAD')),
  attempt_count integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, outbox_id),
  UNIQUE (tenant_id, dedupe_key),
  FOREIGN KEY (tenant_id, intent_id, event_sequence) REFERENCES intent_events (tenant_id, intent_id, event_sequence)
);
CREATE INDEX outbox_messages_due_idx ON outbox_messages (state, next_attempt_at);

-- ------------------------------------------------------------ data lifecycle
CREATE TABLE lifecycle_events (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  lifecycle_id bigint GENERATED ALWAYS AS IDENTITY,
  action text NOT NULL CHECK (action IN ('ACCESS_EXPORT', 'IDENTITY_REVOKED', 'RETENTION_PURGE')),
  subject_digest bytea NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  actor text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, lifecycle_id)
);
CREATE TRIGGER lifecycle_events_append_only
  BEFORE UPDATE OR DELETE ON lifecycle_events
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- ------------------------------------------------------- row-level security
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tenants', 'adapter_accounts', 'encrypted_identities', 'recipients',
    'recipient_mapping_versions', 'channel_events', 'channel_event_observations', 'payment_intents',
    'intent_events', 'submission_attempts', 'outbox_messages', 'lifecycle_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO passround_app USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO passround_app', t);
  END LOOP;
END $$;
GRANT UPDATE ON payment_intents, submission_attempts, outbox_messages, tenants TO passround_app;
GRANT DELETE ON encrypted_identities TO passround_app;
GRANT SELECT ON intent_state_transitions TO passround_app;
GRANT EXECUTE ON FUNCTION passround_current_tenant() TO passround_app;

-- ---- 0003_approval_binding_policy
-- M03: deterministic policy snapshots, passkey credentials, exact approvals, recipient invitations
-- and the durable RecipientBindingRegistry update journal.

-- Offchain mapping versions mirror confirmed onchain registry versions. An unlinked party is
-- version 0 (no onchain binding yet); version N >= 1 exists only after BindingUpdated/Revoked N.
ALTER TABLE recipient_mapping_versions DROP CONSTRAINT recipient_mapping_versions_version_check;
ALTER TABLE recipient_mapping_versions ADD CONSTRAINT recipient_mapping_versions_version_check CHECK (version >= 0);

-- Delivery target is fixed when an intent is created (needed for invitation-derived intents).
ALTER TABLE payment_intents ADD COLUMN delivery_target_id bigint NULL;

CREATE OR REPLACE FUNCTION payment_intents_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'payment_intents rows are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.tenant_id, NEW.intent_id, NEW.operation_digest, NEW.schema_version, NEW.mode, NEW.channel, NEW.channel_code,
      NEW.adapter_account_id, NEW.tenant_commitment, NEW.adapter_account_commitment, NEW.conversation_hash,
      NEW.source_message_id_hash, NEW.source_event_id_hash, NEW.sender_platform_id_hash, NEW.sender_wallet,
      NEW.recipient_commitment, NEW.recipient_mapping_id, NEW.recipient_mapping_version, NEW.recipient_wallet,
      NEW.asset, NEW.amount_minor, NEW.purpose_digest, NEW.chain_id, NEW.vault, NEW.binding_registry, NEW.nonce,
      NEW.expires_at_unix, NEW.policy_digest, NEW.semantic_fingerprint, NEW.provenance, NEW.created_at,
      NEW.delivery_target_id)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.intent_id, OLD.operation_digest, OLD.schema_version, OLD.mode, OLD.channel, OLD.channel_code,
      OLD.adapter_account_id, OLD.tenant_commitment, OLD.adapter_account_commitment, OLD.conversation_hash,
      OLD.source_message_id_hash, OLD.source_event_id_hash, OLD.sender_platform_id_hash, OLD.sender_wallet,
      OLD.recipient_commitment, OLD.recipient_mapping_id, OLD.recipient_mapping_version, OLD.recipient_wallet,
      OLD.asset, OLD.amount_minor, OLD.purpose_digest, OLD.chain_id, OLD.vault, OLD.binding_registry, OLD.nonce,
      OLD.expires_at_unix, OLD.policy_digest, OLD.semantic_fingerprint, OLD.provenance, OLD.created_at,
      OLD.delivery_target_id) THEN
    RAISE EXCEPTION 'payment_intents identity columns are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.possible_duplicate_of IS DISTINCT FROM NEW.possible_duplicate_of
     OR OLD.supersedes_intent_id IS DISTINCT FROM NEW.supersedes_intent_id THEN
    RAISE EXCEPTION 'payment_intents lineage columns are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.signed_user_operation_hash IS NOT NULL AND NEW.signed_user_operation_hash IS DISTINCT FROM OLD.signed_user_operation_hash THEN
    RAISE EXCEPTION 'signed UserOperation hash is write-once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.settlement_tx_hash IS NOT NULL AND NEW.settlement_tx_hash IS DISTINCT FROM OLD.settlement_tx_hash THEN
    RAISE EXCEPTION 'settlement tx hash is write-once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF NEW.row_version <> OLD.row_version + 1 THEN
    RAISE EXCEPTION 'row_version must advance by exactly one' USING ERRCODE = 'serialization_failure';
  END IF;
  IF NEW.state <> OLD.state AND NOT EXISTS (
    SELECT 1 FROM intent_state_transitions t WHERE t.from_state = OLD.state AND t.to_state = NEW.state
  ) THEN
    RAISE EXCEPTION 'illegal intent transition % -> %', OLD.state, NEW.state USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- ------------------------------------------------------------- policy
CREATE TABLE policy_snapshots (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  policy_digest bytea NOT NULL CHECK (octet_length(policy_digest) = 32),
  policy_version integer NOT NULL CHECK (policy_version >= 1),
  body jsonb NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, policy_digest),
  UNIQUE (tenant_id, policy_version)
);
CREATE TRIGGER policy_snapshots_append_only BEFORE UPDATE OR DELETE ON policy_snapshots
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

CREATE TABLE tenant_policy_state (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (tenant_id),
  active_policy_digest bytea NOT NULL,
  frozen boolean NOT NULL DEFAULT false,
  resource_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, active_policy_digest) REFERENCES policy_snapshots (tenant_id, policy_digest)
);

CREATE TABLE policy_config_events (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  event_id bigint GENERATED ALWAYS AS IDENTITY,
  action text NOT NULL CHECK (action IN ('POLICY_ACTIVATED', 'TENANT_FROZEN', 'TENANT_UNFROZEN')),
  policy_digest bytea NULL,
  actor text NOT NULL,
  actor_role text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, event_id)
);
CREATE TRIGGER policy_config_events_append_only BEFORE UPDATE OR DELETE ON policy_config_events
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- ---------------------------------------------------------- passkeys
CREATE TABLE passkey_credentials (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  credential_id text NOT NULL,
  smart_account bytea NULL CHECK (smart_account IS NULL OR octet_length(smart_account) = 20),
  role text NOT NULL CHECK (role IN ('PARTICIPANT', 'DUAL_CONTROL_APPROVER')),
  qx bytea NOT NULL CHECK (octet_length(qx) = 32),
  qy bytea NOT NULL CHECK (octet_length(qy) = 32),
  rp_id text NOT NULL,
  sign_count bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, credential_id)
);

-- ---------------------------------------------------------- approvals
-- The immutable signed envelope; one approval per intent revision (INV-04).
CREATE TABLE approvals (
  tenant_id uuid NOT NULL,
  intent_id bytea NOT NULL,
  smart_account bytea NOT NULL,
  user_op_hash bytea NOT NULL CHECK (octet_length(user_op_hash) = 32),
  signed_user_op bytea NOT NULL,
  envelope_digest bytea NOT NULL,
  account_nonce numeric(78, 0) NOT NULL,
  call_plan_digest bytea NOT NULL,
  credential_id text NOT NULL,
  sign_count bigint NOT NULL,
  policy_decision text NOT NULL,
  dual_control jsonb NULL,
  verification jsonb NOT NULL,
  expires_at_unix bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, intent_id),
  UNIQUE (tenant_id, user_op_hash),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES payment_intents (tenant_id, intent_id)
);
CREATE TRIGGER approvals_append_only BEFORE UPDATE OR DELETE ON approvals
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- -------------------------------------------------------- invitations
CREATE TABLE recipient_invitations (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  invitation_id uuid NOT NULL,
  mapping_id uuid NOT NULL,
  token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest) = 32),
  adapter_account_id uuid NOT NULL,
  source_event_id_hash bytea NOT NULL,
  pending_request jsonb NOT NULL,
  delivery_target_id bigint NULL,
  expires_at timestamptz NOT NULL,
  state text NOT NULL CHECK (state IN ('OPEN', 'ACCEPTED', 'INTENT_CREATED', 'EXPIRED')),
  binding_update_id uuid NULL,
  intent_id bytea NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, invitation_id),
  UNIQUE (tenant_id, adapter_account_id, source_event_id_hash),
  FOREIGN KEY (tenant_id, mapping_id) REFERENCES recipients (tenant_id, mapping_id)
);

-- --------------------------------------------------- binding journal
CREATE TABLE binding_updates (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  update_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('BIND', 'REVOKE')),
  mapping_id uuid NOT NULL,
  recipient_commitment bytea NOT NULL,
  expected_version bigint NOT NULL,
  new_version bigint NOT NULL CHECK (new_version = expected_version + 1),
  new_wallet bytea NULL,
  nonce bytea NOT NULL,
  update_expires_at bigint NOT NULL,
  update_digest bytea NOT NULL,
  authority_signature bytea NOT NULL,
  recipient_signature bytea NULL,
  state text NOT NULL CHECK (state IN ('READY', 'SUBMITTING', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED', 'REVERTED', 'EXPIRED')),
  fencing_token bigint NOT NULL DEFAULT 0,
  lease_owner text NULL,
  lease_expires_at timestamptz NULL,
  tx_hash bytea NULL,
  submissions integer NOT NULL DEFAULT 0,
  invitation_id uuid NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, update_id),
  UNIQUE (tenant_id, update_digest),
  -- Defense in depth beside onchain compare-and-set: one journaled update per target version.
  UNIQUE (tenant_id, recipient_commitment, new_version),
  CHECK ((kind = 'BIND') = (new_wallet IS NOT NULL)),
  CHECK (submissions <= 1),
  FOREIGN KEY (tenant_id, mapping_id) REFERENCES recipients (tenant_id, mapping_id)
);
CREATE INDEX binding_updates_work_idx ON binding_updates (state, lease_expires_at);

CREATE TABLE binding_update_events (
  tenant_id uuid NOT NULL,
  update_id uuid NOT NULL,
  seq integer NOT NULL,
  from_state text NULL,
  to_state text NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, update_id, seq),
  FOREIGN KEY (tenant_id, update_id) REFERENCES binding_updates (tenant_id, update_id)
);
CREATE TRIGGER binding_update_events_append_only BEFORE UPDATE OR DELETE ON binding_update_events
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

CREATE FUNCTION binding_updates_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'binding_updates rows are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.kind, NEW.mapping_id, NEW.recipient_commitment, NEW.expected_version, NEW.new_version, NEW.new_wallet,
      NEW.nonce, NEW.update_expires_at, NEW.update_digest, NEW.authority_signature, NEW.recipient_signature)
     IS DISTINCT FROM
     (OLD.kind, OLD.mapping_id, OLD.recipient_commitment, OLD.expected_version, OLD.new_version, OLD.new_wallet,
      OLD.nonce, OLD.update_expires_at, OLD.update_digest, OLD.authority_signature, OLD.recipient_signature) THEN
    RAISE EXCEPTION 'binding update identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.tx_hash IS NOT NULL AND NEW.tx_hash IS DISTINCT FROM OLD.tx_hash THEN
    RAISE EXCEPTION 'binding update tx hash is write-once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state IN ('CONFIRMED', 'REVERTED', 'EXPIRED') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'binding update % is terminal', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER binding_updates_guard BEFORE UPDATE OR DELETE ON binding_updates
  FOR EACH ROW EXECUTE FUNCTION binding_updates_guard();

-- ------------------------------------------------------------- RLS
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['policy_snapshots', 'tenant_policy_state', 'policy_config_events', 'passkey_credentials',
    'approvals', 'recipient_invitations', 'binding_updates', 'binding_update_events']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO passround_app USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO passround_app', t);
  END LOOP;
END $$;
GRANT UPDATE ON tenant_policy_state, passkey_credentials, recipient_invitations, binding_updates TO passround_app;

-- ---- 0004_reconciliation_outbox
-- M04: fenced submission, chain observations, post-funding economic actions, reconciliation cases,
-- outbox delivery attempts and alerts.

-- Submission attempts gain a lease; at most one attempt per intent in V1 (INV-01, INV-06).
ALTER TABLE submission_attempts ADD COLUMN lease_expires_at timestamptz NULL;
ALTER TABLE submission_attempts ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE submission_attempts ADD CONSTRAINT submission_attempts_single CHECK (submission_generation = 1);
ALTER TABLE submission_attempts ADD COLUMN evidence jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE chain_observations (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  observation_id bigint GENERATED ALWAYS AS IDENTITY,
  subject_kind text NOT NULL CHECK (subject_kind IN ('INTENT', 'ACTION')),
  intent_id bytea NOT NULL,
  action_id uuid NULL,
  reader text NOT NULL,
  tx_hash bytea NULL,
  block_number numeric(78, 0) NULL,
  receipt_status text NOT NULL,
  verdict text NOT NULL,
  decoded jsonb NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, observation_id)
);
CREATE INDEX chain_observations_intent_idx ON chain_observations (tenant_id, intent_id);
CREATE TRIGGER chain_observations_append_only BEFORE UPDATE OR DELETE ON chain_observations
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- Post-funding CLAIM / REFUND / CANCEL actions have their own durable journal (TDD 7.2).
CREATE TABLE economic_actions (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  action_id uuid NOT NULL,
  intent_id bytea NOT NULL,
  action_type text NOT NULL CHECK (action_type IN ('CLAIM', 'REFUND', 'CANCEL')),
  actor bytea NOT NULL CHECK (octet_length(actor) = 20),
  action_digest bytea NOT NULL,
  calldata_hash bytea NOT NULL,
  signed_user_op bytea NOT NULL,
  user_op_hash bytea NOT NULL,
  envelope_digest bytea NOT NULL,
  consent jsonb NULL,
  expires_at_unix bigint NOT NULL,
  state text NOT NULL CHECK (state IN ('READY', 'AUTHORIZED', 'SUBMITTING', 'SUBMITTED', 'UNKNOWN', 'CONFIRMED', 'REVERTED', 'EXPIRED')),
  fencing_token bigint NOT NULL DEFAULT 0,
  lease_owner text NULL,
  lease_expires_at timestamptz NULL,
  tx_hash bytea NULL,
  submissions integer NOT NULL DEFAULT 0 CHECK (submissions <= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, action_id),
  UNIQUE (tenant_id, action_digest),
  UNIQUE (tenant_id, user_op_hash),
  FOREIGN KEY (tenant_id, intent_id) REFERENCES payment_intents (tenant_id, intent_id)
);
-- A nonterminal or UNKNOWN action blocks every conflicting action on the same intent.
CREATE UNIQUE INDEX economic_actions_one_open ON economic_actions (tenant_id, intent_id)
  WHERE state IN ('AUTHORIZED', 'SUBMITTING', 'SUBMITTED', 'UNKNOWN');

CREATE TABLE economic_action_events (
  tenant_id uuid NOT NULL,
  action_id uuid NOT NULL,
  seq integer NOT NULL,
  from_state text NULL,
  to_state text NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, action_id, seq),
  FOREIGN KEY (tenant_id, action_id) REFERENCES economic_actions (tenant_id, action_id)
);
CREATE TRIGGER economic_action_events_append_only BEFORE UPDATE OR DELETE ON economic_action_events
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

CREATE FUNCTION economic_actions_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'economic_actions rows are never deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW.intent_id, NEW.action_type, NEW.actor, NEW.action_digest, NEW.calldata_hash, NEW.signed_user_op, NEW.user_op_hash,
      NEW.envelope_digest, NEW.consent, NEW.expires_at_unix)
     IS DISTINCT FROM
     (OLD.intent_id, OLD.action_type, OLD.actor, OLD.action_digest, OLD.calldata_hash, OLD.signed_user_op, OLD.user_op_hash,
      OLD.envelope_digest, OLD.consent, OLD.expires_at_unix) THEN
    RAISE EXCEPTION 'economic action identity is immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.tx_hash IS NOT NULL AND NEW.tx_hash IS DISTINCT FROM OLD.tx_hash THEN
    RAISE EXCEPTION 'economic action tx hash is write-once' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF OLD.state IN ('CONFIRMED', 'REVERTED', 'EXPIRED') AND NEW.state <> OLD.state THEN
    RAISE EXCEPTION 'economic action % is terminal', OLD.state USING ERRCODE = 'check_violation';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER economic_actions_guard BEFORE UPDATE OR DELETE ON economic_actions
  FOR EACH ROW EXECUTE FUNCTION economic_actions_guard();

-- Recipient consent for cancellation is stored append-only before any sender operation.
CREATE TABLE cancellation_consents (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  consent_id uuid NOT NULL,
  intent_id bytea NOT NULL,
  consent_digest bytea NOT NULL,
  consent_expiry bigint NOT NULL,
  recipient bytea NOT NULL,
  signature bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, consent_id),
  UNIQUE (tenant_id, consent_digest)
);
CREATE TRIGGER cancellation_consents_append_only BEFORE UPDATE OR DELETE ON cancellation_consents
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- ------------------------------------------------------------- cases
CREATE TABLE reconciliation_cases (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  case_id uuid NOT NULL,
  intent_id bytea NOT NULL,
  reason text NOT NULL CHECK (reason IN ('UNKNOWN_OUTCOME', 'PROVIDER_DISAGREEMENT', 'CHAIN_EVIDENCE_MISMATCH', 'STALLED_SUBMISSION',
    'REVERTED', 'DELIVERY_UNCERTAIN', 'ACTION_UNKNOWN', 'REFUND_ELIGIBLE')),
  severity text NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  state text NOT NULL CHECK (state IN ('OPEN', 'ACKNOWLEDGED', 'RESOLVED')),
  owner text NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  resource_version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz NULL,
  PRIMARY KEY (tenant_id, case_id)
);
CREATE UNIQUE INDEX reconciliation_cases_one_open ON reconciliation_cases (tenant_id, intent_id, reason) WHERE state <> 'RESOLVED';

CREATE TABLE case_events (
  tenant_id uuid NOT NULL,
  case_id uuid NOT NULL,
  seq integer NOT NULL,
  action text NOT NULL,
  actor text NOT NULL,
  note text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, case_id, seq),
  FOREIGN KEY (tenant_id, case_id) REFERENCES reconciliation_cases (tenant_id, case_id)
);
CREATE TRIGGER case_events_append_only BEFORE UPDATE OR DELETE ON case_events
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

-- ------------------------------------------------------------ outbox
CREATE TABLE outbox_attempts (
  tenant_id uuid NOT NULL,
  outbox_id bigint NOT NULL,
  attempt_no integer NOT NULL,
  result text NOT NULL CHECK (result IN ('ACCEPTED', 'DELIVERED', 'FAILED', 'UNKNOWN')),
  provider_ref text NULL,
  error text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, outbox_id, attempt_no),
  FOREIGN KEY (tenant_id, outbox_id) REFERENCES outbox_messages (tenant_id, outbox_id)
);
CREATE TRIGGER outbox_attempts_append_only BEFORE UPDATE OR DELETE ON outbox_attempts
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();
ALTER TABLE outbox_messages ADD COLUMN kind text NOT NULL DEFAULT 'STATUS' CHECK (kind IN ('STATUS', 'RESEND'));
ALTER TABLE outbox_messages ADD COLUMN last_error text NULL;
ALTER TABLE outbox_messages ADD COLUMN lease_expires_at timestamptz NULL;

-- ------------------------------------------------------------ alerts
CREATE TABLE alerts (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  alert_id uuid NOT NULL,
  dedupe_key text NOT NULL,
  condition text NOT NULL,
  intent_id bytea NULL,
  severity text NOT NULL CHECK (severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL')),
  value_minor numeric(29, 0) NOT NULL DEFAULT 0,
  age_seconds bigint NOT NULL DEFAULT 0,
  state text NOT NULL CHECK (state IN ('FIRING', 'ACKNOWLEDGED', 'RESOLVED')),
  escalations integer NOT NULL DEFAULT 0,
  notify_failures integer NOT NULL DEFAULT 0,
  first_seen timestamptz NOT NULL DEFAULT now(),
  last_seen timestamptz NOT NULL DEFAULT now(),
  acknowledged_by text NULL,
  resolved_at timestamptz NULL,
  PRIMARY KEY (tenant_id, alert_id)
);
CREATE UNIQUE INDEX alerts_one_active ON alerts (tenant_id, dedupe_key) WHERE state <> 'RESOLVED';

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['chain_observations', 'economic_actions', 'economic_action_events', 'cancellation_consents',
    'reconciliation_cases', 'case_events', 'outbox_attempts', 'alerts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO passround_app USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO passround_app', t);
  END LOOP;
END $$;
GRANT UPDATE ON economic_actions, reconciliation_cases, alerts TO passround_app;

-- ---- 0005_operator_console
-- M07: tenant-scoped operators, sessions with step-up assurance, append-only operator audit.
CREATE TABLE operators (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  operator_id text NOT NULL,
  role text NOT NULL CHECK (role IN ('OPERATOR_VIEWER', 'SUPPORT', 'RECONCILER', 'SECURITY_ADMIN', 'TENANT_ADMIN')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REMOVED')),
  credential_id text NULL,
  qx bytea NULL,
  qy bytea NULL,
  sign_count bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, operator_id)
);

CREATE TABLE operator_sessions (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  operator_id text NOT NULL,
  role_at_issue text NOT NULL,
  expires_at timestamptz NOT NULL,
  step_up_until timestamptz NULL,
  revoked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id),
  FOREIGN KEY (tenant_id, operator_id) REFERENCES operators (tenant_id, operator_id)
);

-- Every privileged read, command and denial; corrections are new rows (INV-12).
CREATE TABLE operator_audit (
  tenant_id uuid NOT NULL,
  audit_id bigint GENERATED ALWAYS AS IDENTITY,
  operator_id text NULL,
  role text NULL,
  route text NOT NULL,
  object_ref text NULL,
  action text NOT NULL,
  reason text NULL,
  result text NOT NULL CHECK (result IN ('ALLOWED', 'DENIED', 'COMPLETED', 'FAILED')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, audit_id)
);
CREATE TRIGGER operator_audit_append_only BEFORE UPDATE OR DELETE ON operator_audit
  FOR EACH ROW EXECUTE FUNCTION passround_forbid_mutation();

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['operators', 'operator_sessions', 'operator_audit']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO passround_app USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO passround_app', t);
  END LOOP;
END $$;
GRANT UPDATE ON operators, operator_sessions TO passround_app;

-- ---- 0006_security_hardening
-- Security hardening after the M09 review.
-- 1. Recipient mappings remember the channel account (not just the handle) that first bound them, so a
--    reassigned username cannot accept a later invitation for the same mapping.
ALTER TABLE recipients ADD COLUMN bound_platform_digest bytea NULL CHECK (bound_platform_digest IS NULL OR octet_length(bound_platform_digest) = 32);
GRANT UPDATE (bound_platform_digest) ON recipients TO passround_app;

-- 2. Operator step-up is bound to one action, not to the whole session.
ALTER TABLE operator_sessions ADD COLUMN step_up_action text NULL;

-- 3. Durable single-use record for authentication challenges (login nonces, step-up nonces, app-session
--    challenges). Survives restarts and is shared by every process. Holds digests only.
CREATE TABLE used_challenges (
  purpose text NOT NULL,
  challenge_digest bytea NOT NULL CHECK (octet_length(challenge_digest) = 32),
  expires_at timestamptz NOT NULL,
  used_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (purpose, challenge_digest)
);
GRANT SELECT, INSERT, DELETE ON used_challenges TO passround_app;

-- ---- 0007_action_retry_after_terminal
-- F-18 (audit run-1): a CLAIM/REFUND/CANCEL that ended REVERTED or EXPIRED without consuming the account
-- nonce rebuilds the identical UserOperation (same nonce, canonical calldata, fixed gas), so table-wide
-- uniqueness on user_op_hash / action_digest made a contract-permitted retry impossible (INV-10).
-- Uniqueness now covers only live and CONFIRMED actions; economic_actions_one_open still allows at most
-- one unresolved action per intent, and terminal rows stay immutable history.
ALTER TABLE economic_actions DROP CONSTRAINT economic_actions_tenant_id_action_digest_key;
ALTER TABLE economic_actions DROP CONSTRAINT economic_actions_tenant_id_user_op_hash_key;
CREATE UNIQUE INDEX economic_actions_live_action_digest ON economic_actions (tenant_id, action_digest)
  WHERE state NOT IN ('REVERTED', 'EXPIRED');
CREATE UNIQUE INDEX economic_actions_live_user_op_hash ON economic_actions (tenant_id, user_op_hash)
  WHERE state NOT IN ('REVERTED', 'EXPIRED');
CREATE INDEX economic_actions_user_op_hash ON economic_actions (tenant_id, user_op_hash);

-- ---- 0008_invitation_declined
-- F-23 (audit run-1): when a binding confirms but the stored request is no longer valid (sender no longer
-- bound to that wallet, or recipient wallet equals sender wallet), the worker records DECLINED instead of
-- creating a CLAIM intent.
ALTER TABLE recipient_invitations DROP CONSTRAINT recipient_invitations_state_check;
ALTER TABLE recipient_invitations ADD CONSTRAINT recipient_invitations_state_check
  CHECK (state IN ('OPEN', 'ACCEPTED', 'INTENT_CREATED', 'EXPIRED', 'DECLINED'));

-- ---- 0009_reserved_payments
-- DR-0003: reserved payments. A RESERVE intent (mode 2) is funded for a recipient identity that has no
-- wallet yet: recipient wallet is the zero address and the mapping version is 0 (the UNLINKED version).
-- Only the sender can later release it to the registry-bound wallet (economic action RELEASE).
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_mode_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_mode_check CHECK (mode IN (0, 1, 2));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_recipient_mapping_version_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_recipient_mapping_version_check
  CHECK (recipient_mapping_version >= 1 OR (mode = 2 AND recipient_mapping_version = 0));
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_reserve_has_no_wallet
  CHECK (mode <> 2 OR recipient_wallet = '\x0000000000000000000000000000000000000000'::bytea);

INSERT INTO intent_state_transitions (from_state, to_state) VALUES
  ('SUBMITTED', 'RESERVED'), ('UNKNOWN', 'RESERVED'),
  ('RESERVED', 'RELEASABLE'), ('RESERVED', 'REFUNDABLE'),
  ('RELEASABLE', 'CONFIRMED'), ('RELEASABLE', 'REFUNDABLE');

ALTER TABLE economic_actions DROP CONSTRAINT economic_actions_action_type_check;
ALTER TABLE economic_actions ADD CONSTRAINT economic_actions_action_type_check
  CHECK (action_type IN ('CLAIM', 'REFUND', 'CANCEL', 'RELEASE'));

-- BOUND: the recipient's binding for a reserved payment is confirmed; the sender's release is next.
ALTER TABLE recipient_invitations DROP CONSTRAINT recipient_invitations_state_check;
ALTER TABLE recipient_invitations ADD CONSTRAINT recipient_invitations_state_check
  CHECK (state IN ('OPEN', 'ACCEPTED', 'INTENT_CREATED', 'EXPIRED', 'DECLINED', 'BOUND'));

-- ---- 0010_direct_address_transfer
-- DR-0007: direct transfer to a raw EVM address. A TRANSFER intent (mode 3) pays an address the sender typed
-- with a plain USDC transfer from the sender's account (no vault, no registry binding): the recipient wallet
-- is that address and the mapping version is 0 (no binding exists). Confirmed only from the USDC Transfer log.
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_mode_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_mode_check CHECK (mode IN (0, 1, 2, 3));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_recipient_mapping_version_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_recipient_mapping_version_check
  CHECK (recipient_mapping_version >= 1 OR (mode IN (2, 3) AND recipient_mapping_version = 0));
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_transfer_names_wallet
  CHECK (mode <> 3 OR recipient_wallet <> '\x0000000000000000000000000000000000000000'::bytea);

-- ---- 0011_app_attest_keys
-- M06: Apple App Attest keys of the iMessage companion app. A key is stored once, after its attestation
-- object verified against Apple's App Attestation Root CA, the App ID and the nonce; later requests are
-- assertions signed by that key whose counter must strictly increase. No phone number or Apple ID is stored.
CREATE TABLE app_attest_keys (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  key_id bytea NOT NULL CHECK (octet_length(key_id) = 32),
  public_key bytea NOT NULL CHECK (octet_length(public_key) = 65),
  sign_count bigint NOT NULL CHECK (sign_count >= 0),
  environment text NOT NULL CHECK (environment IN ('development', 'production')),
  receipt bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NULL,
  PRIMARY KEY (tenant_id, key_id)
);
ALTER TABLE app_attest_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON app_attest_keys TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON app_attest_keys TO passround_app;
GRANT UPDATE (sign_count, last_used_at) ON app_attest_keys TO passround_app;

-- ---- 0012_more_channels
-- DR-0009: WhatsApp (WA01), Discord (DC01), Slack (SL01) and SMS (SM01) channels. Until a vault that accepts
-- these codes is deployed they create TRANSFER intents only (enforced in validateTerms).
ALTER TABLE adapter_accounts DROP CONSTRAINT adapter_accounts_channel_check;
ALTER TABLE adapter_accounts ADD CONSTRAINT adapter_accounts_channel_check
  CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS'));
ALTER TABLE recipients DROP CONSTRAINT recipients_channel_code_check;
ALTER TABLE recipients ADD CONSTRAINT recipients_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_check
  CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_code_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea));
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_matches_code CHECK (
  (channel = 'TELEGRAM' AND channel_code = '\x54473031'::bytea) OR (channel = 'IMESSAGE' AND channel_code = '\x494d3031'::bytea) OR
  (channel = 'WHATSAPP' AND channel_code = '\x57413031'::bytea) OR (channel = 'DISCORD' AND channel_code = '\x44433031'::bytea) OR
  (channel = 'SLACK' AND channel_code = '\x534c3031'::bytea) OR (channel = 'SMS' AND channel_code = '\x534d3031'::bytea));
-- The vault accepts only TG01 and IM01: every other channel's intent is a TRANSFER (mode 3).
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_vault_channel
  CHECK (mode = 3 OR channel IN ('TELEGRAM', 'IMESSAGE'));
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check
  CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS'));

-- ---- 0013_vault_channels
-- DR-0010: ClaimVaultV2 also accepts WA01, DC01, SL01 and SM01. Which extra channels a vault accepts is recorded
-- per tenant, chain and vault, and only after that vault confirmed it onchain (`pnpm ops enable-vault-channels`).
-- A vault payment (mode 0, 1 or 2) from WhatsApp, Discord, Slack or SMS is refused unless its exact vault is
-- recorded here for that channel. Telegram and iMessage need no row (every vault accepts them), and a TRANSFER
-- (mode 3) never reaches a vault. This replaces the static DR-0009 check without loosening it for the V1 vault.
CREATE TABLE vault_channels (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  chain_id numeric(78, 0) NOT NULL CHECK (chain_id > 0),
  vault bytea NOT NULL CHECK (octet_length(vault) = 20),
  channel text NOT NULL CHECK (channel IN ('WHATSAPP', 'DISCORD', 'SLACK', 'SMS')),
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, chain_id, vault, channel)
);
ALTER TABLE vault_channels ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON vault_channels TO passround_app USING (tenant_id = passround_current_tenant());
GRANT SELECT ON vault_channels TO passround_app;

ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_vault_channel;

CREATE FUNCTION passround_check_vault_channel() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode = 3 OR NEW.channel IN ('TELEGRAM', 'IMESSAGE') THEN
    RETURN NEW;
  END IF;
  IF EXISTS (
    SELECT 1 FROM vault_channels v
    WHERE v.tenant_id = NEW.tenant_id AND v.chain_id = NEW.chain_id AND v.vault = NEW.vault AND v.channel = NEW.channel
  ) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'vault does not accept channel % for vault payments (DR-0010)', NEW.channel
    USING ERRCODE = 'check_violation', CONSTRAINT = 'payment_intents_vault_channel';
END
$$;

CREATE TRIGGER payment_intents_vault_channel BEFORE INSERT OR UPDATE OF mode, channel, vault ON payment_intents
  FOR EACH ROW EXECUTE FUNCTION passround_check_vault_channel();

-- ---- 0014_messenger_instagram
-- DR-0011: Facebook Messenger (FB01) and Instagram (IG01). No vault accepts these codes yet, so the
-- payment_intents_vault_channel trigger (0013) keeps them to TRANSFER (mode 3): vault_channels does not
-- even allow a row for them.
ALTER TABLE adapter_accounts DROP CONSTRAINT adapter_accounts_channel_check;
ALTER TABLE adapter_accounts ADD CONSTRAINT adapter_accounts_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM'));
ALTER TABLE recipients DROP CONSTRAINT recipients_channel_code_check;
ALTER TABLE recipients ADD CONSTRAINT recipients_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_code_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_matches_code;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_matches_code CHECK (
  (channel = 'TELEGRAM' AND channel_code = '\x54473031'::bytea) OR (channel = 'IMESSAGE' AND channel_code = '\x494d3031'::bytea) OR
  (channel = 'WHATSAPP' AND channel_code = '\x57413031'::bytea) OR (channel = 'DISCORD' AND channel_code = '\x44433031'::bytea) OR
  (channel = 'SLACK' AND channel_code = '\x534c3031'::bytea) OR (channel = 'SMS' AND channel_code = '\x534d3031'::bytea) OR
  (channel = 'MESSENGER' AND channel_code = '\x46423031'::bytea) OR (channel = 'INSTAGRAM' AND channel_code = '\x49473031'::bytea));
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM'));

-- ---- 0015_usernames_one_wallet
-- DR-0012: one Passround username and one wallet per person.
--
-- wallet_identities lists the chat identities (sender mappings) that use a passkey wallet: the one that set it
-- up and every one linked later. A link needs both a handoff from that chat and the wallet's own passkey.
-- History is kept: unlinking stamps unlinked_at, and a later re-link inserts a new row.
CREATE TABLE wallet_identities (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  link_id bigint GENERATED ALWAYS AS IDENTITY,
  mapping_id uuid NOT NULL,
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  channel text NOT NULL CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM')),
  linked_via text NOT NULL CHECK (linked_via IN ('SETUP', 'LINK')),
  created_at timestamptz NOT NULL DEFAULT now(),
  unlinked_at timestamptz NULL,
  PRIMARY KEY (tenant_id, link_id)
);
CREATE UNIQUE INDEX wallet_identities_one_active ON wallet_identities (tenant_id, mapping_id) WHERE unlinked_at IS NULL;
CREATE INDEX wallet_identities_account ON wallet_identities (tenant_id, smart_account);
ALTER TABLE wallet_identities ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_identities TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON wallet_identities TO passround_app;
GRANT UPDATE (unlinked_at) ON wallet_identities TO passround_app;

-- One username per wallet and one wallet per username, claimed with the wallet's passkey. ASCII only, so a
-- homoglyph of another name cannot be registered; no leading, trailing or repeated separators.
CREATE TABLE usernames (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  handle text NOT NULL CHECK (handle ~ '^[a-z0-9][a-z0-9._]{1,18}[a-z0-9]$' AND handle !~ '[._]{2}'),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, handle)
);
CREATE UNIQUE INDEX usernames_one_per_wallet ON usernames (tenant_id, smart_account);
ALTER TABLE usernames ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON usernames TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON usernames TO passround_app;

-- ---- 0016_owner_alerts
-- DR-0016 owner alerts: remember which alerts were already sent to the owner's Telegram, so each alert is sent
-- once when it starts firing, again only when its severity rises, and once when it resolves.
-- Delivery state only: nothing here can change money state.
ALTER TABLE alerts ADD COLUMN owner_notified_severity text NULL
  CHECK (owner_notified_severity IN ('LOW', 'MEDIUM', 'HIGH', 'CRITICAL'));
ALTER TABLE alerts ADD COLUMN owner_notified_at timestamptz NULL;
ALTER TABLE alerts ADD COLUMN owner_resolved_notified_at timestamptz NULL;

-- ---- 0017_vault_channels_v3
-- DR-0015: ClaimVaultV3 also accepts Messenger (FB01) and Instagram (IG01). A row is still written only after the
-- configured vault said so onchain (`ops enable-vault-channels`), and the preflight re-reads every row.
ALTER TABLE vault_channels DROP CONSTRAINT vault_channels_channel_check;
ALTER TABLE vault_channels ADD CONSTRAINT vault_channels_channel_check
  CHECK (channel IN ('WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM'));

-- ---- 0018_reddit_x
-- DR-0018: Reddit (RD01) and X (XC01), private messages only. No vault accepts these codes, so the
-- payment_intents_vault_channel trigger (0013) keeps them to TRANSFER (mode 3) and username payments.
ALTER TABLE adapter_accounts DROP CONSTRAINT adapter_accounts_channel_check;
ALTER TABLE adapter_accounts ADD CONSTRAINT adapter_accounts_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X'));
ALTER TABLE recipients DROP CONSTRAINT recipients_channel_code_check;
ALTER TABLE recipients ADD CONSTRAINT recipients_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea, '\x52443031'::bytea, '\x58433031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_code_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea, '\x52443031'::bytea, '\x58433031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_matches_code;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_matches_code CHECK (
  (channel = 'TELEGRAM' AND channel_code = '\x54473031'::bytea) OR (channel = 'IMESSAGE' AND channel_code = '\x494d3031'::bytea) OR
  (channel = 'WHATSAPP' AND channel_code = '\x57413031'::bytea) OR (channel = 'DISCORD' AND channel_code = '\x44433031'::bytea) OR
  (channel = 'SLACK' AND channel_code = '\x534c3031'::bytea) OR (channel = 'SMS' AND channel_code = '\x534d3031'::bytea) OR
  (channel = 'MESSENGER' AND channel_code = '\x46423031'::bytea) OR (channel = 'INSTAGRAM' AND channel_code = '\x49473031'::bytea) OR
  (channel = 'REDDIT' AND channel_code = '\x52443031'::bytea) OR (channel = 'X' AND channel_code = '\x58433031'::bytea));
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X'));
ALTER TABLE wallet_identities DROP CONSTRAINT wallet_identities_channel_check;
ALTER TABLE wallet_identities ADD CONSTRAINT wallet_identities_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X'));

-- ---- 0019_wallet_link_codes
-- DR-0019 (security scan M5): linking a new chat to an existing wallet needs a one-time code issued in a chat
-- that already uses that wallet. A forwarded "wallet" link therefore cannot attach someone else's chat to the
-- victim's wallet, even if the victim taps through the passkey prompt. Only a digest of the code is stored.
CREATE TABLE wallet_link_codes (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  code_digest bytea NOT NULL CHECK (octet_length(code_digest) = 32),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  expires_at timestamptz NOT NULL,
  used_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, code_digest)
);
CREATE INDEX wallet_link_codes_account ON wallet_link_codes (tenant_id, smart_account);
ALTER TABLE wallet_link_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_link_codes TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON wallet_link_codes TO passround_app;
GRANT UPDATE (used_at) ON wallet_link_codes TO passround_app;

-- ---- 0020_web_channel
-- DR-0024: WEB (WB01), payments started on the /me web dashboard. No vault accepts this code, so the
-- payment_intents_vault_channel trigger (0013) keeps them to TRANSFER (mode 3) and username payments.
ALTER TABLE adapter_accounts DROP CONSTRAINT adapter_accounts_channel_check;
ALTER TABLE adapter_accounts ADD CONSTRAINT adapter_accounts_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB'));
ALTER TABLE recipients DROP CONSTRAINT recipients_channel_code_check;
ALTER TABLE recipients ADD CONSTRAINT recipients_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea, '\x52443031'::bytea, '\x58433031'::bytea, '\x57423031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_code_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea, '\x52443031'::bytea, '\x58433031'::bytea, '\x57423031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_matches_code;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_matches_code CHECK (
  (channel = 'TELEGRAM' AND channel_code = '\x54473031'::bytea) OR (channel = 'IMESSAGE' AND channel_code = '\x494d3031'::bytea) OR
  (channel = 'WHATSAPP' AND channel_code = '\x57413031'::bytea) OR (channel = 'DISCORD' AND channel_code = '\x44433031'::bytea) OR
  (channel = 'SLACK' AND channel_code = '\x534c3031'::bytea) OR (channel = 'SMS' AND channel_code = '\x534d3031'::bytea) OR
  (channel = 'MESSENGER' AND channel_code = '\x46423031'::bytea) OR (channel = 'INSTAGRAM' AND channel_code = '\x49473031'::bytea) OR
  (channel = 'REDDIT' AND channel_code = '\x52443031'::bytea) OR (channel = 'X' AND channel_code = '\x58433031'::bytea) OR
  (channel = 'WEB' AND channel_code = '\x57423031'::bytea));
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB'));
ALTER TABLE wallet_identities DROP CONSTRAINT wallet_identities_channel_check;
ALTER TABLE wallet_identities ADD CONSTRAINT wallet_identities_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB'));

-- ---- 0021_wallet_profiles
-- DR-0025: the public face of a wallet on the web app: a display name and a short bio, set by the wallet's owner
-- (a signed-in dashboard session). No money data lives here. Plain text only; the app escapes it when shown.
CREATE TABLE wallet_profiles (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  display_name text NOT NULL DEFAULT '' CHECK (char_length(display_name) <= 40),
  bio text NOT NULL DEFAULT '' CHECK (char_length(bio) <= 160),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, smart_account)
);
ALTER TABLE wallet_profiles ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_profiles TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON wallet_profiles TO passround_app;
GRANT UPDATE (display_name, bio, updated_at) ON wallet_profiles TO passround_app;

-- ---- 0022_wallet_images
-- DR-0027: a profile picture and a banner per wallet, set by the wallet's owner (a signed-in dashboard session)
-- and shown on the dashboard and the public /@name page. Raster images only (PNG, JPEG, WebP, checked by their
-- leading bytes on the server); never SVG or HTML. No money data lives here.
CREATE TABLE wallet_images (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  kind text NOT NULL CHECK (kind IN ('avatar', 'banner')),
  content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'image/webp')),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 1572864),
  sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, smart_account, kind)
);
ALTER TABLE wallet_images ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_images TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON wallet_images TO passround_app;
GRANT UPDATE (content_type, bytes, sha256, updated_at) ON wallet_images TO passround_app;

-- ---- 0023_usernames_set_once
-- DR-0032: an Passround username is set once and never changes. The application role already has only SELECT and
-- INSERT on usernames (0015); this refuses UPDATE, DELETE and TRUNCATE for every role, operators included, so a
-- name that pay links, QR codes and saved contacts point at can never be handed to someone else.
CREATE FUNCTION passround_username_set_once() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'usernames are set once and never changed (DR-0032): % is not permitted', TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER usernames_set_once
  BEFORE UPDATE OR DELETE ON usernames
  FOR EACH ROW EXECUTE FUNCTION passround_username_set_once();
CREATE TRIGGER usernames_no_truncate
  BEFORE TRUNCATE ON usernames
  FOR EACH STATEMENT EXECUTE FUNCTION passround_username_set_once();

-- DR-0032 section 4: the app usernames each wallet's chats have proven (a Telegram, Discord or Instagram name),
-- recorded when that chat writes to the bot. Only keyed digests are stored: the alias lookup digest of
-- `tg:@name` (and the like) and a commitment to the chat account that proved it. Used to refuse paying your own
-- name in another app as a self-payment. A name proven by another account moves to it; a renamed account drops
-- its old name.
CREATE TABLE proven_usernames (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  alias_lookup_digest bytea NOT NULL CHECK (octet_length(alias_lookup_digest) = 32),
  platform_digest bytea NOT NULL CHECK (octet_length(platform_digest) = 32),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  proven_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, alias_lookup_digest)
);
CREATE INDEX proven_usernames_platform ON proven_usernames (tenant_id, platform_digest);
ALTER TABLE proven_usernames ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON proven_usernames TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON proven_usernames TO passround_app;
GRANT UPDATE (platform_digest, smart_account, proven_at) ON proven_usernames TO passround_app;

-- DR-0032 section 4: the sender's release step shows who connected (the app and the name the sender paid). New
-- recipients point at their encrypted alias (encrypted_identities, kind RECIPIENT_ALIAS); older rows stay NULL and
-- show the app only. Set once at INSERT, like every other recipients column.
ALTER TABLE recipients ADD COLUMN alias_identity_id bigint NULL;

-- ---- 0024_trusted_recipients
-- DR-0033: trusted people. A sender who released a reservation with the passkey may trust that exact wallet; a
-- later payment to the same identity is then direct while its binding still names that wallet at that version.
-- Addresses and ids only: no name, number or chat id.
CREATE TABLE trusted_recipients (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  sender_wallet bytea NOT NULL CHECK (octet_length(sender_wallet) = 20),
  mapping_id uuid NOT NULL,
  wallet bytea NOT NULL CHECK (octet_length(wallet) = 20),
  binding_version bigint NOT NULL CHECK (binding_version > 0),
  trusted_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz NULL,
  PRIMARY KEY (tenant_id, sender_wallet, mapping_id),
  CHECK (wallet <> sender_wallet)
);
ALTER TABLE trusted_recipients ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON trusted_recipients TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON trusted_recipients TO passround_app;
GRANT UPDATE (wallet, binding_version, trusted_at, removed_at) ON trusted_recipients TO passround_app;

-- ---- 0025_trusted_wallets
-- DR-0033 (amended): trust someone who already has Passround, by username or wallet address, from the website with
-- the signed-in wallet's passkey. A payment to any app username or phone number whose registry binding names that
-- wallet is then direct to it. Addresses only.
CREATE TABLE trusted_wallets (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  sender_wallet bytea NOT NULL CHECK (octet_length(sender_wallet) = 20),
  wallet bytea NOT NULL CHECK (octet_length(wallet) = 20),
  trusted_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz NULL,
  PRIMARY KEY (tenant_id, sender_wallet, wallet),
  CHECK (wallet <> sender_wallet)
);
ALTER TABLE trusted_wallets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON trusted_wallets TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON trusted_wallets TO passround_app;
GRANT UPDATE (trusted_at, removed_at) ON trusted_wallets TO passround_app;

-- ---- 0026_phone_invites
-- DR-0034: a phone number that was paid (DR-0032) can be told by Passround itself with a Meta-approved WhatsApp
-- template, once the sender's passkey has funded the reservation. The number is kept only in encrypted_identities
-- (target_identity_id); this table holds no number, name or chat id. Rows end SENT, FAILED or EXPIRED.
CREATE TABLE phone_invites (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  invitation_id uuid NOT NULL,
  target_identity_id bigint NOT NULL,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'SENT', 'FAILED', 'EXPIRED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  provider_ref text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, invitation_id)
);
CREATE INDEX phone_invites_open ON phone_invites (tenant_id) WHERE state = 'OPEN';
ALTER TABLE phone_invites ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON phone_invites TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON phone_invites TO passround_app;
GRANT UPDATE (state, attempts, provider_ref, updated_at) ON phone_invites TO passround_app;

-- ---- 0027_web_vault_channel
-- DR-0035: the website (WEB, WB01) may hold reservations once the vault itself accepts WB01 (ClaimVaultV3:
-- proposed by vault governance, active after the 48-hour delay). It is recorded here only after the vault says so
-- onchain, like every other extra channel.
ALTER TABLE vault_channels DROP CONSTRAINT vault_channels_channel_check;
ALTER TABLE vault_channels ADD CONSTRAINT vault_channels_channel_check
  CHECK (channel IN ('WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'WEB'));

-- ---- 0028_bridge_transfers
-- DR-0039: USDC brought to an Passround wallet from another chain with Circle CCTP V2. The person's own wallet burns
-- it on the source chain; Passround only relays Circle's attested message to Arc. Addresses, hashes and amounts only.
CREATE TABLE bridge_transfers (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  transfer_id bigint GENERATED ALWAYS AS IDENTITY,
  wallet bytea NOT NULL CHECK (octet_length(wallet) = 20),
  src_domain integer NOT NULL CHECK (src_domain >= 0),
  src_tx_hash bytea NOT NULL CHECK (octet_length(src_tx_hash) = 32),
  state text NOT NULL DEFAULT 'PENDING'
    CHECK (state IN ('PENDING', 'MINTED', 'MINTED_ELSEWHERE', 'REJECTED', 'EXPIRED')),
  amount_minor bigint NULL CHECK (amount_minor >= 0),
  reason text NULL,
  mint_tx_hash bytea NULL CHECK (mint_tx_hash IS NULL OR octet_length(mint_tx_hash) = 32),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transfer_id),
  UNIQUE (tenant_id, src_domain, src_tx_hash)
);
CREATE INDEX bridge_transfers_wallet ON bridge_transfers (tenant_id, wallet, created_at DESC);
CREATE INDEX bridge_transfers_pending ON bridge_transfers (tenant_id) WHERE state = 'PENDING';
ALTER TABLE bridge_transfers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bridge_transfers TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON bridge_transfers TO passround_app;
GRANT UPDATE (state, amount_minor, reason, mint_tx_hash, attempts, updated_at) ON bridge_transfers TO passround_app;

-- ---- 0029_x402_agents
-- DR-0040: AI agents and x402.
-- agent_wallets: the agent addresses a wallet owner keeps an eye on (an agent holds its own key; Passround never sees
-- it). Removing one only stops showing it.
CREATE TABLE agent_wallets (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  owner_wallet bytea NOT NULL CHECK (octet_length(owner_wallet) = 20),
  agent bytea NOT NULL CHECK (octet_length(agent) = 20),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 40),
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz NULL,
  PRIMARY KEY (tenant_id, owner_wallet, agent),
  CHECK (agent <> owner_wallet)
);
ALTER TABLE agent_wallets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON agent_wallets TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON agent_wallets TO passround_app;
GRANT UPDATE (label, created_at, removed_at) ON agent_wallets TO passround_app;

-- x402_payments: x402 "exact" payments to an Passround username, settled by Passround submitting the payer's signed
-- EIP-3009 authorization (it cannot change the payer, payee or amount). One row per (payer, nonce): a retried
-- request returns the first outcome and never submits twice.
CREATE TABLE x402_payments (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  payment_id bigint GENERATED ALWAYS AS IDENTITY,
  payee_wallet bytea NOT NULL CHECK (octet_length(payee_wallet) = 20),
  payer bytea NOT NULL CHECK (octet_length(payer) = 20),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  auth_nonce bytea NOT NULL CHECK (octet_length(auth_nonce) = 32),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'SETTLED', 'FAILED')),
  tx_hash bytea NULL CHECK (tx_hash IS NULL OR octet_length(tx_hash) = 32),
  note text NULL CHECK (note IS NULL OR char_length(note) <= 140),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, payment_id),
  UNIQUE (tenant_id, payer, auth_nonce)
);
CREATE INDEX x402_payments_payee ON x402_payments (tenant_id, payee_wallet, created_at DESC);
CREATE INDEX x402_payments_payer ON x402_payments (tenant_id, payer, created_at DESC);
ALTER TABLE x402_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON x402_payments TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON x402_payments TO passround_app;
GRANT UPDATE (state, tx_hash, updated_at) ON x402_payments TO passround_app;

-- ---- 0030_wallet_moves
-- DR-0041: a person moved from a wallet made on the old host to a new wallet on the new host. Both passkeys proved
-- it (the old one on the old host, the new one by issuing the move code on the new host). A wallet moves away at most
-- once, and a move is never changed or undone. The username follows a recorded move; the usernames row itself is
-- never updated (DR-0032), so no operator can hand a name to another wallet.
CREATE TABLE wallet_moves (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  from_wallet bytea NOT NULL CHECK (octet_length(from_wallet) = 20),
  to_wallet bytea NOT NULL CHECK (octet_length(to_wallet) = 20),
  moved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, from_wallet),
  CHECK (from_wallet <> to_wallet)
);
CREATE INDEX wallet_moves_to ON wallet_moves (tenant_id, to_wallet);
ALTER TABLE wallet_moves ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_moves TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON wallet_moves TO passround_app;

CREATE FUNCTION passround_wallet_move_final() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'wallet moves are final (DR-0041): % is not permitted', TG_OP
    USING ERRCODE = 'integrity_constraint_violation';
END $$;
CREATE TRIGGER wallet_moves_final
  BEFORE UPDATE OR DELETE ON wallet_moves
  FOR EACH ROW EXECUTE FUNCTION passround_wallet_move_final();
CREATE TRIGGER wallet_moves_no_truncate
  BEFORE TRUNCATE ON wallet_moves
  FOR EACH STATEMENT EXECUTE FUNCTION passround_wallet_move_final();

-- ---- 0031_waitlist
-- DR-0050: the pre-launch email waitlist. Only the email address is kept, encrypted with the tenant's identity key
-- (AES-256-GCM, like encrypted_identities); email_digest is a keyed HMAC so the same address is stored once without
-- a plaintext index. Rows older than the retention period are purged by the daily lifecycle job (NFR-08).
CREATE TABLE waitlist_emails (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  email_digest bytea NOT NULL CHECK (octet_length(email_digest) = 32),
  key_version integer NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, email_digest)
);
CREATE INDEX waitlist_emails_created ON waitlist_emails (tenant_id, created_at);
ALTER TABLE waitlist_emails ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON waitlist_emails TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON waitlist_emails TO passround_app;

-- ---- 0032_email_invites
-- DR-0051: an email address that was paid is told by Passround itself, once the sender's passkey has funded the
-- reservation. The address is kept only in encrypted_identities (target_identity_id). The email carries a one-time
-- link; only its digest is stored (link_digest), and opening it proves the inbox and leads to the invitation.
CREATE TABLE email_invites (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  invitation_id uuid NOT NULL,
  target_identity_id bigint NOT NULL,
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'SENT', 'FAILED', 'EXPIRED')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  provider_ref text NULL,
  link_digest bytea NULL CHECK (link_digest IS NULL OR octet_length(link_digest) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, invitation_id)
);
CREATE INDEX email_invites_open ON email_invites (tenant_id) WHERE state = 'OPEN';
CREATE UNIQUE INDEX email_invites_link ON email_invites (tenant_id, link_digest) WHERE link_digest IS NOT NULL;
ALTER TABLE email_invites ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON email_invites TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON email_invites TO passround_app;
GRANT UPDATE (state, attempts, provider_ref, link_digest, updated_at) ON email_invites TO passround_app;

-- ---- 0033_chat_apps
-- DR-0053/DR-0054: Google Chat (GC01), Microsoft Teams (MT01), LINE (LN01), Viber (VB01), WeChat (WC01), RCS (RC01)
-- and XMTP (XM01). No vault accepts these codes until vault governance adds one (DR-0035), so until then the
-- payment_intents_vault_channel trigger (0013) keeps them to TRANSFER (mode 3) and username payments.
ALTER TABLE adapter_accounts DROP CONSTRAINT adapter_accounts_channel_check;
ALTER TABLE adapter_accounts ADD CONSTRAINT adapter_accounts_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB', 'GOOGLE_CHAT', 'TEAMS', 'LINE', 'VIBER', 'WECHAT', 'RCS', 'XMTP'));
ALTER TABLE recipients DROP CONSTRAINT recipients_channel_code_check;
ALTER TABLE recipients ADD CONSTRAINT recipients_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea, '\x52443031'::bytea, '\x58433031'::bytea, '\x57423031'::bytea, '\x47433031'::bytea, '\x4d543031'::bytea, '\x4c4e3031'::bytea, '\x56423031'::bytea, '\x57433031'::bytea, '\x52433031'::bytea, '\x584d3031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB', 'GOOGLE_CHAT', 'TEAMS', 'LINE', 'VIBER', 'WECHAT', 'RCS', 'XMTP'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_code_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea, '\x46423031'::bytea, '\x49473031'::bytea, '\x52443031'::bytea, '\x58433031'::bytea, '\x57423031'::bytea, '\x47433031'::bytea, '\x4d543031'::bytea, '\x4c4e3031'::bytea, '\x56423031'::bytea, '\x57433031'::bytea, '\x52433031'::bytea, '\x584d3031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_matches_code;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_matches_code CHECK (
  (channel = 'TELEGRAM' AND channel_code = '\x54473031'::bytea) OR
  (channel = 'IMESSAGE' AND channel_code = '\x494d3031'::bytea) OR
  (channel = 'WHATSAPP' AND channel_code = '\x57413031'::bytea) OR
  (channel = 'DISCORD' AND channel_code = '\x44433031'::bytea) OR
  (channel = 'SLACK' AND channel_code = '\x534c3031'::bytea) OR
  (channel = 'SMS' AND channel_code = '\x534d3031'::bytea) OR
  (channel = 'MESSENGER' AND channel_code = '\x46423031'::bytea) OR
  (channel = 'INSTAGRAM' AND channel_code = '\x49473031'::bytea) OR
  (channel = 'REDDIT' AND channel_code = '\x52443031'::bytea) OR
  (channel = 'X' AND channel_code = '\x58433031'::bytea) OR
  (channel = 'WEB' AND channel_code = '\x57423031'::bytea) OR
  (channel = 'GOOGLE_CHAT' AND channel_code = '\x47433031'::bytea) OR
  (channel = 'TEAMS' AND channel_code = '\x4d543031'::bytea) OR
  (channel = 'LINE' AND channel_code = '\x4c4e3031'::bytea) OR
  (channel = 'VIBER' AND channel_code = '\x56423031'::bytea) OR
  (channel = 'WECHAT' AND channel_code = '\x57433031'::bytea) OR
  (channel = 'RCS' AND channel_code = '\x52433031'::bytea) OR
  (channel = 'XMTP' AND channel_code = '\x584d3031'::bytea));
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB', 'GOOGLE_CHAT', 'TEAMS', 'LINE', 'VIBER', 'WECHAT', 'RCS', 'XMTP'));
ALTER TABLE wallet_identities DROP CONSTRAINT wallet_identities_channel_check;
ALTER TABLE wallet_identities ADD CONSTRAINT wallet_identities_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB', 'GOOGLE_CHAT', 'TEAMS', 'LINE', 'VIBER', 'WECHAT', 'RCS', 'XMTP'));
ALTER TABLE vault_channels DROP CONSTRAINT vault_channels_channel_check;
ALTER TABLE vault_channels ADD CONSTRAINT vault_channels_channel_check
  CHECK (channel IN ('WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'WEB', 'GOOGLE_CHAT', 'TEAMS', 'LINE', 'VIBER', 'WECHAT', 'RCS', 'XMTP'));

-- ---- 0034_audit_run2
-- Audit run-2 (docs/security/audits/2026-11-25-cloudflare-quick).
--
-- F-26: a link code records where it was issued. Only a code issued by a passkey-proven website session
-- (WEB_PASSKEY) can name the target wallet of a DR-0041 move. A code that a chat issued (CHAT) still links a new chat,
-- which separately needs the target wallet's passkey, but it can no longer authorize a move. Unused codes that exist
-- now count as CHAT (they expire within 10 minutes).
ALTER TABLE wallet_link_codes
  ADD COLUMN issued_via text NOT NULL DEFAULT 'CHAT' CHECK (issued_via IN ('CHAT', 'WEB_PASSKEY'));

-- F-28: a CCTP burn is registered per wallet. Whoever reports a public transaction hash first no longer owns it: the
-- worker relays only the row whose wallet is the attested mintRecipient and rejects the others.
ALTER TABLE bridge_transfers DROP CONSTRAINT bridge_transfers_tenant_id_src_domain_src_tx_hash_key;
ALTER TABLE bridge_transfers
  ADD CONSTRAINT bridge_transfers_per_wallet UNIQUE (tenant_id, src_domain, src_tx_hash, wallet);

-- NV-1: an x402 payment remembers until when its authorization can still settle. While an earlier attempt with the
-- same payer, payee and amount is PENDING (its outcome unknown) and still valid, a new nonce is not submitted (INV-06).
ALTER TABLE x402_payments ADD COLUMN valid_before timestamptz NULL;

-- ---- 0035_x_chat
-- DR-0059: X Chat (encrypted DMs). The bot's secrets for the X Chat API, each AES-256-GCM encrypted under the
-- tenant data key (TenantKeys.encrypt, with kind and ref as associated data). Nothing here is readable without the
-- deployment's key-encryption key, which is not in the database.
--   OAUTH         ref ''          the @Passroundapp OAuth 2.0 access and refresh token (refreshed under a row lock)
--   PENDING_AUTH  ref state hash  a sign-in started by the owner: the PKCE verifier, single use, 10 minutes
--   IDENTITY      ref ''          the X Chat private key blob and its registered signing key version
--   CONVERSATION  ref conv id     the conversation keys a decrypted key change gave, so a restart can still read
CREATE TABLE x_chat_secrets (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  adapter_account_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('OAUTH', 'PENDING_AUTH', 'IDENTITY', 'CONVERSATION')),
  ref text NOT NULL CHECK (char_length(ref) <= 128),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 17 AND 262144),
  key_version integer NOT NULL,
  expires_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, adapter_account_id, kind, ref)
);
ALTER TABLE x_chat_secrets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON x_chat_secrets TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON x_chat_secrets TO passround_app;
GRANT UPDATE (nonce, ciphertext, key_version, expires_at, updated_at) ON x_chat_secrets TO passround_app;

-- ---- 0036_web_sign_in
-- DR-0060: sign in to the website with a linked chat account or an email code, and stored, revocable sessions.
--
-- web_sessions          one row per website session. The cookie carries a random id; only its SHA-256 is stored.
--                       level PASSKEY may do everything the session allowed before; level LINKED ("view and start")
--                       is refused by every route that changes the profile, trust, agents, bridge, ramp or links.
-- web_sign_in_states    a sign-in started with X or Discord: the PKCE verifier, encrypted, single use, 10 minutes.
-- wallet_emails         the one email address a wallet linked (proved with a code), encrypted; looked up by digest.
-- email_codes           a 6-digit code sent to an email address: only its keyed digest, 5 tries, 10 minutes.
-- wallet_notice_targets where to tell a wallet's chats about a new sign-in: the last private chat each linked app
--                       wrote from, encrypted. Removed when that chat is unlinked or after 180 days without use.
CREATE TABLE web_sessions (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  session_hash bytea NOT NULL CHECK (octet_length(session_hash) = 32),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  level text NOT NULL CHECK (level IN ('PASSKEY', 'LINKED')),
  provider text NOT NULL CHECK (provider IN ('PASSKEY', 'TELEGRAM', 'X', 'DISCORD', 'EMAIL')),
  device text NOT NULL DEFAULT '' CHECK (char_length(device) <= 80),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz NULL,
  PRIMARY KEY (tenant_id, session_hash)
);
CREATE INDEX web_sessions_account ON web_sessions (tenant_id, smart_account, created_at DESC);
ALTER TABLE web_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_sessions TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON web_sessions TO passround_app;
GRANT UPDATE (level, provider, last_seen_at, expires_at, revoked_at) ON web_sessions TO passround_app;

CREATE TABLE web_sign_in_states (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  state_hash bytea NOT NULL CHECK (octet_length(state_hash) = 32),
  provider text NOT NULL CHECK (provider IN ('X', 'DISCORD')),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 17 AND 4096),
  key_version integer NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, state_hash)
);
ALTER TABLE web_sign_in_states ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_sign_in_states TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON web_sign_in_states TO passround_app;

CREATE TABLE wallet_emails (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  email_digest bytea NOT NULL CHECK (octet_length(email_digest) = 32),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 17 AND 1024),
  key_version integer NOT NULL,
  verified_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, smart_account)
);
CREATE UNIQUE INDEX wallet_emails_one_wallet ON wallet_emails (tenant_id, email_digest);
ALTER TABLE wallet_emails ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_emails TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON wallet_emails TO passround_app;

CREATE TABLE email_codes (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  purpose text NOT NULL CHECK (purpose IN ('LINK', 'SIGN_IN')),
  email_digest bytea NOT NULL CHECK (octet_length(email_digest) = 32),
  code_digest bytea NOT NULL CHECK (octet_length(code_digest) = 32),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  tries integer NOT NULL DEFAULT 0 CHECK (tries BETWEEN 0 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, purpose, email_digest)
);
ALTER TABLE email_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON email_codes TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON email_codes TO passround_app;
GRANT UPDATE (code_digest, smart_account, tries, created_at, expires_at) ON email_codes TO passround_app;

CREATE TABLE wallet_notice_targets (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  smart_account bytea NOT NULL CHECK (octet_length(smart_account) = 20),
  channel text NOT NULL,
  adapter_account_id uuid NOT NULL,
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 12),
  ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) BETWEEN 17 AND 2048),
  key_version integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, smart_account, channel)
);
ALTER TABLE wallet_notice_targets ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_notice_targets TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON wallet_notice_targets TO passround_app;
GRANT UPDATE (adapter_account_id, nonce, ciphertext, key_version, updated_at) ON wallet_notice_targets TO passround_app;

-- ---- 0037_security_low
-- Security scan 2026-11-26, LOW findings.
--
-- email_codes           F29: one code per (purpose, address, wallet), so one wallet cannot spend or replace a code
--                       another wallet asked for. F20: requester_digest ties a sign-in code to the browser that asked
--                       for it; a wrong guess from any other browser does not count against it.
-- email_code_issues     F23: how many codes went to one address in the current 24-hour window (tries no longer reset
--                       to nothing with every new code).
-- wallet_notice_targets F28: the linked identity that wrote the row; it is used only while that identity is linked.
-- web_wallet_attempts   F21: one row per website wallet creation that passed the daily cap, kept even when the
--                       registration then fails, so the cap counts what was actually deployed.
DELETE FROM email_codes;
ALTER TABLE email_codes DROP CONSTRAINT email_codes_pkey;
ALTER TABLE email_codes ADD PRIMARY KEY (tenant_id, purpose, email_digest, smart_account);
ALTER TABLE email_codes
  ADD COLUMN requester_digest bytea NULL CHECK (requester_digest IS NULL OR octet_length(requester_digest) = 32);
GRANT UPDATE (requester_digest) ON email_codes TO passround_app;

CREATE TABLE email_code_issues (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  purpose text NOT NULL CHECK (purpose IN ('LINK', 'SIGN_IN')),
  email_digest bytea NOT NULL CHECK (octet_length(email_digest) = 32),
  window_start timestamptz NOT NULL DEFAULT now(),
  issued integer NOT NULL DEFAULT 0 CHECK (issued >= 0),
  PRIMARY KEY (tenant_id, purpose, email_digest)
);
ALTER TABLE email_code_issues ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON email_code_issues TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON email_code_issues TO passround_app;
GRANT UPDATE (window_start, issued) ON email_code_issues TO passround_app;

ALTER TABLE wallet_notice_targets ADD COLUMN mapping_id uuid NULL;
GRANT UPDATE (mapping_id) ON wallet_notice_targets TO passround_app;

CREATE TABLE web_wallet_attempts (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  attempt_id bigint GENERATED ALWAYS AS IDENTITY,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, attempt_id)
);
CREATE INDEX web_wallet_attempts_created ON web_wallet_attempts (tenant_id, created_at);
ALTER TABLE web_wallet_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON web_wallet_attempts TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT, DELETE ON web_wallet_attempts TO passround_app;

-- ---- 0038_gateway
-- DR-0063: USDC moved to a Passround wallet from the person's Circle Gateway unified balance. Their own wallet signs the
-- burn intent (recipient: their Passround wallet); Passround asks Circle for the attestation and mints it on Arc.
-- Addresses, amounts, the intent's salt and Circle's attestation only.
CREATE TABLE gateway_transfers (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  transfer_id bigint GENERATED ALWAYS AS IDENTITY,
  wallet bytea NOT NULL CHECK (octet_length(wallet) = 20),
  depositor bytea NOT NULL CHECK (octet_length(depositor) = 20),
  src_domain integer NOT NULL CHECK (src_domain >= 0),
  value_minor bigint NOT NULL CHECK (value_minor > 0),
  max_fee_minor bigint NOT NULL CHECK (max_fee_minor >= 0),
  max_block_height numeric(78, 0) NOT NULL CHECK (max_block_height >= 0),
  salt bytea NOT NULL CHECK (octet_length(salt) = 32),
  state text NOT NULL DEFAULT 'PREPARED'
    CHECK (state IN ('PREPARED', 'SUBMITTING', 'ATTESTED', 'UNKNOWN', 'MINTED', 'MINTED_ELSEWHERE', 'EXPIRED',
                     'FAILED', 'ABANDONED')),
  gateway_transfer_id text NULL CHECK (gateway_transfer_id IS NULL OR char_length(gateway_transfer_id) <= 100),
  attestation bytea NULL CHECK (attestation IS NULL OR octet_length(attestation) <= 8192),
  attestation_signature bytea NULL CHECK (attestation_signature IS NULL OR octet_length(attestation_signature) <= 512),
  expiration_block numeric(30, 0) NULL,
  from_block numeric(30, 0) NULL,
  mint_tx_hash bytea NULL CHECK (mint_tx_hash IS NULL OR octet_length(mint_tx_hash) = 32),
  reason text NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transfer_id),
  UNIQUE (tenant_id, salt)
);
CREATE INDEX gateway_transfers_wallet ON gateway_transfers (tenant_id, wallet, created_at DESC);
CREATE INDEX gateway_transfers_open ON gateway_transfers (tenant_id) WHERE state IN ('PREPARED', 'ATTESTED', 'UNKNOWN');
ALTER TABLE gateway_transfers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON gateway_transfers TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON gateway_transfers TO passround_app;
GRANT UPDATE (state, gateway_transfer_id, attestation, attestation_signature, expiration_block, from_block,
              mint_tx_hash, reason, attempts, updated_at) ON gateway_transfers TO passround_app;

-- ---- 0039_checkout
-- DR-0066: "Pay with Passround" checkout. A registered merchant creates a checkout session for an amount; the buyer pays
-- it on Passround with an ordinary DIRECT payment approved by their passkey; the merchant learns of it by a signed webhook.
-- The recipient is always the merchant's wallet, proven by that wallet's passkey when the merchant was claimed.
-- Only digests of the API key and the claim code are stored; the webhook secret is derived from the tenant key.
CREATE TABLE checkout_merchants (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  merchant_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 2 AND 60),
  wallet bytea NULL CHECK (wallet IS NULL OR octet_length(wallet) = 20),
  return_origins text[] NOT NULL CHECK (cardinality(return_origins) BETWEEN 1 AND 5),
  webhook_url text NULL CHECK (webhook_url IS NULL OR char_length(webhook_url) <= 500),
  api_key_digest bytea NOT NULL CHECK (octet_length(api_key_digest) = 32),
  webhook_key_version integer NOT NULL DEFAULT 1 CHECK (webhook_key_version > 0),
  claim_digest bytea NULL CHECK (claim_digest IS NULL OR octet_length(claim_digest) = 32),
  claim_expires_at timestamptz NULL,
  max_session_minor bigint NOT NULL CHECK (max_session_minor > 0),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'ACTIVE', 'DISABLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, merchant_id),
  UNIQUE (api_key_digest),
  CHECK (state <> 'ACTIVE' OR wallet IS NOT NULL)
);
CREATE UNIQUE INDEX checkout_merchants_claim ON checkout_merchants (claim_digest) WHERE claim_digest IS NOT NULL;
ALTER TABLE checkout_merchants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_merchants TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON checkout_merchants TO passround_app;
GRANT UPDATE (wallet, claim_digest, claim_expires_at, state, updated_at) ON checkout_merchants TO passround_app;

CREATE TABLE checkout_sessions (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  merchant_id uuid NOT NULL,
  idempotency_digest bytea NOT NULL CHECK (octet_length(idempotency_digest) = 32),
  request_digest bytea NOT NULL CHECK (octet_length(request_digest) = 32),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  order_ref text NOT NULL CHECK (char_length(order_ref) BETWEEN 1 AND 64),
  success_url text NOT NULL CHECK (char_length(success_url) <= 500),
  cancel_url text NOT NULL CHECK (char_length(cancel_url) <= 500),
  state text NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN', 'PAID', 'EXPIRED')),
  -- The one payment attempt this session may currently have. A new attempt replaces it only when it can no longer
  -- move money (never while its outcome is unknown).
  intent_id bytea NULL CHECK (intent_id IS NULL OR octet_length(intent_id) = 32),
  payer_wallet bytea NULL CHECK (payer_wallet IS NULL OR octet_length(payer_wallet) = 20),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  share_username boolean NOT NULL DEFAULT false,
  tx_hash bytea NULL CHECK (tx_hash IS NULL OR octet_length(tx_hash) = 32),
  refund_intent_id bytea NULL CHECK (refund_intent_id IS NULL OR octet_length(refund_intent_id) = 32),
  refund_attempts integer NOT NULL DEFAULT 0 CHECK (refund_attempts >= 0),
  -- A short lease while one request starts an attempt, so two tabs cannot both start one.
  lock_until timestamptz NULL,
  expires_at timestamptz NOT NULL,
  paid_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id),
  FOREIGN KEY (tenant_id, merchant_id) REFERENCES checkout_merchants (tenant_id, merchant_id),
  UNIQUE (tenant_id, merchant_id, idempotency_digest),
  CHECK (state <> 'PAID' OR (intent_id IS NOT NULL AND paid_at IS NOT NULL))
);
CREATE INDEX checkout_sessions_merchant ON checkout_sessions (tenant_id, merchant_id, created_at DESC);
CREATE INDEX checkout_sessions_open ON checkout_sessions (tenant_id, expires_at) WHERE state = 'OPEN';
CREATE INDEX checkout_sessions_intent ON checkout_sessions (tenant_id, intent_id) WHERE intent_id IS NOT NULL;
ALTER TABLE checkout_sessions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_sessions TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON checkout_sessions TO passround_app;
GRANT UPDATE (state, intent_id, payer_wallet, attempts, share_username, tx_hash, refund_intent_id, refund_attempts,
              lock_until, paid_at, updated_at) ON checkout_sessions TO passround_app;

-- Webhook events: one per session and type, delivered with retries for 24 hours. The body is stored exactly as it
-- is signed, so every retry carries the same event id and the same bytes.
CREATE TABLE checkout_events (
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  merchant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  type text NOT NULL CHECK (type IN ('checkout.paid', 'checkout.expired')),
  body text NOT NULL CHECK (char_length(body) <= 4000),
  state text NOT NULL DEFAULT 'PENDING' CHECK (state IN ('PENDING', 'DELIVERED', 'FAILED', 'NO_WEBHOOK')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_at timestamptz NOT NULL DEFAULT now(),
  last_status integer NULL,
  last_error text NULL CHECK (last_error IS NULL OR char_length(last_error) <= 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz NULL,
  PRIMARY KEY (tenant_id, event_id),
  FOREIGN KEY (tenant_id, session_id) REFERENCES checkout_sessions (tenant_id, session_id),
  UNIQUE (tenant_id, session_id, type)
);
CREATE INDEX checkout_events_due ON checkout_events (tenant_id, next_at) WHERE state = 'PENDING';
CREATE INDEX checkout_events_merchant ON checkout_events (tenant_id, merchant_id, created_at DESC);
ALTER TABLE checkout_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_events TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON checkout_events TO passround_app;
GRANT UPDATE (state, attempts, next_at, last_status, last_error, delivered_at) ON checkout_events TO passround_app;

-- ---- 0040_chain_transfers
-- DR-0067: USDC that reached a Passround wallet outside Passround (another wallet, x402, a bridge mint), read from the chain's
-- Transfer logs so Activity and the totals match the balance. Only what the chain already shows; nothing moves money.
CREATE TABLE wallet_chain_transfers (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  tx_hash bytea NOT NULL CHECK (octet_length(tx_hash) = 32),
  log_index integer NOT NULL CHECK (log_index >= 0),
  wallet bytea NOT NULL CHECK (octet_length(wallet) = 20),
  from_addr bytea NOT NULL CHECK (octet_length(from_addr) = 20),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  block_number bigint NOT NULL CHECK (block_number >= 0),
  block_time timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, tx_hash, log_index)
);
CREATE INDEX wallet_chain_transfers_wallet ON wallet_chain_transfers (tenant_id, wallet, block_time DESC);
ALTER TABLE wallet_chain_transfers ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON wallet_chain_transfers TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON wallet_chain_transfers TO passround_app;

-- Where the reader goes on from (the next block not yet read).
CREATE TABLE chain_transfer_cursors (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (tenant_id),
  next_block bigint NOT NULL CHECK (next_block >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE chain_transfer_cursors ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON chain_transfer_cursors TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON chain_transfer_cursors TO passround_app;
GRANT UPDATE (next_block, updated_at) ON chain_transfer_cursors TO passround_app;

-- ---- 0041_checkout_wallet
-- DR-0068: a checkout paid from any Arc wallet with a signed USDC authorization (EIP-3009) that Passround submits.
-- A session can now be PAID without a Passround payment intent; `paid_with` says which way it was paid.
ALTER TABLE checkout_sessions DROP CONSTRAINT checkout_sessions_check;
ALTER TABLE checkout_sessions ADD COLUMN paid_with text NULL CHECK (paid_with IS NULL OR paid_with IN ('PASSKEY', 'WALLET'));
UPDATE checkout_sessions SET paid_with = 'PASSKEY' WHERE state = 'PAID';
ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_paid
  CHECK (state <> 'PAID' OR (paid_at IS NOT NULL AND (intent_id IS NOT NULL OR paid_with = 'WALLET')));
GRANT UPDATE (paid_with) ON checkout_sessions TO passround_app;

-- One row per wallet attempt. The authorization's terms (payer, payee, value, expiry, nonce) are fixed here before the
-- buyer signs; from_block is the chain head then. The signature is kept only to submit it and dropped in a final state. At most one attempt per session may be SUBMITTING, UNKNOWN or CONFIRMED.
CREATE TABLE checkout_wallet_payments (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt > 0),
  payer bytea NOT NULL CHECK (octet_length(payer) = 20),
  payee bytea NOT NULL CHECK (octet_length(payee) = 20),
  nonce bytea NOT NULL CHECK (octet_length(nonce) = 32),
  value_minor bigint NOT NULL CHECK (value_minor > 0),
  valid_before bigint NOT NULL CHECK (valid_before > 0),
  from_block bigint NOT NULL CHECK (from_block >= 0),
  signature bytea NULL CHECK (signature IS NULL OR octet_length(signature) = 65),
  state text NOT NULL DEFAULT 'PREPARED'
    CHECK (state IN ('PREPARED', 'SUBMITTING', 'UNKNOWN', 'CONFIRMED', 'FAILED', 'ABANDONED')),
  tx_hash bytea NULL CHECK (tx_hash IS NULL OR octet_length(tx_hash) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, attempt),
  FOREIGN KEY (tenant_id, session_id) REFERENCES checkout_sessions (tenant_id, session_id),
  UNIQUE (tenant_id, nonce)
);
CREATE UNIQUE INDEX checkout_wallet_payments_one_live ON checkout_wallet_payments (tenant_id, session_id)
  WHERE state IN ('SUBMITTING', 'UNKNOWN', 'CONFIRMED');
CREATE INDEX checkout_wallet_payments_open ON checkout_wallet_payments (tenant_id) WHERE state IN ('SUBMITTING', 'UNKNOWN');
ALTER TABLE checkout_wallet_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_wallet_payments TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON checkout_wallet_payments TO passround_app;
GRANT UPDATE (signature, state, tx_hash, updated_at) ON checkout_wallet_payments TO passround_app;

-- ---- 0042_checkout_cctp
-- DR-0070: a checkout paid from another chain. The buyer burns USDC there with Circle CCTP V2; the mint on Arc goes
-- straight to the merchant's wallet. `received_minor` is what reached the merchant (the price plus any unspent fee
-- headroom), which a refund returns.
ALTER TABLE checkout_sessions DROP CONSTRAINT IF EXISTS checkout_sessions_paid_with_check;
ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_paid_with_check
  CHECK (paid_with IS NULL OR paid_with IN ('PASSKEY', 'WALLET', 'CCTP'));
ALTER TABLE checkout_sessions DROP CONSTRAINT checkout_sessions_paid;
ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_paid
  CHECK (state <> 'PAID' OR (paid_at IS NOT NULL AND (intent_id IS NOT NULL OR paid_with IN ('WALLET', 'CCTP'))));
ALTER TABLE checkout_sessions ADD COLUMN received_minor bigint NULL CHECK (received_minor IS NULL OR received_minor > 0);
GRANT UPDATE (received_minor) ON checkout_sessions TO passround_app;

-- One row per attempt. Every term of the burn (chain, speed, mint recipient, gross amount, max fee, hook tag) is fixed
-- here before the buyer signs. BURNED: the burn is on the source chain and cannot be undone, so it never fails and
-- holds the session until the mint. At most one attempt per session may be BURNED or MINTED.
CREATE TABLE checkout_cctp_payments (
  tenant_id uuid NOT NULL,
  session_id uuid NOT NULL,
  attempt integer NOT NULL CHECK (attempt > 0),
  payer bytea NOT NULL CHECK (octet_length(payer) = 20),
  src_domain integer NOT NULL CHECK (src_domain >= 0),
  speed text NOT NULL CHECK (speed IN ('FAST', 'STANDARD')),
  mint_recipient bytea NOT NULL CHECK (octet_length(mint_recipient) = 20),
  gross_minor bigint NOT NULL CHECK (gross_minor > 0),
  max_fee_minor bigint NOT NULL CHECK (max_fee_minor >= 0 AND max_fee_minor < gross_minor),
  tag bytea NOT NULL CHECK (octet_length(tag) = 32),
  state text NOT NULL DEFAULT 'PREPARED' CHECK (state IN ('PREPARED', 'BURNED', 'MINTED', 'REJECTED', 'ABANDONED')),
  src_tx_hash bytea NULL CHECK (src_tx_hash IS NULL OR octet_length(src_tx_hash) = 32),
  cctp_nonce bytea NULL CHECK (cctp_nonce IS NULL OR octet_length(cctp_nonce) = 32),
  net_minor bigint NULL CHECK (net_minor IS NULL OR net_minor > 0),
  fee_minor bigint NULL CHECK (fee_minor IS NULL OR fee_minor >= 0),
  mint_tx_hash bytea NULL CHECK (mint_tx_hash IS NULL OR octet_length(mint_tx_hash) = 32),
  relay_attempts integer NOT NULL DEFAULT 0,
  reason text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, session_id, attempt),
  FOREIGN KEY (tenant_id, session_id) REFERENCES checkout_sessions (tenant_id, session_id),
  UNIQUE (tenant_id, tag),
  UNIQUE (tenant_id, src_domain, src_tx_hash),
  CHECK (state NOT IN ('BURNED', 'MINTED') OR src_tx_hash IS NOT NULL)
);
CREATE UNIQUE INDEX checkout_cctp_payments_one_live ON checkout_cctp_payments (tenant_id, session_id)
  WHERE state IN ('BURNED', 'MINTED');
CREATE INDEX checkout_cctp_payments_burned ON checkout_cctp_payments (tenant_id, updated_at) WHERE state = 'BURNED';
ALTER TABLE checkout_cctp_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON checkout_cctp_payments TO passround_app
  USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant());
GRANT SELECT, INSERT ON checkout_cctp_payments TO passround_app;
GRANT UPDATE (state, src_tx_hash, cctp_nonce, net_minor, fee_minor, mint_tx_hash, relay_attempts, reason, updated_at)
  ON checkout_cctp_payments TO passround_app;

-- ---- 0043_checkout_refunded_event
-- DR-0066 follow-up: a shop's server is told when a paid checkout is refunded (`checkout.refunded`), once per session,
-- like `checkout.paid` and `checkout.expired`.
ALTER TABLE checkout_events DROP CONSTRAINT IF EXISTS checkout_events_type_check;
ALTER TABLE checkout_events ADD CONSTRAINT checkout_events_type_check
  CHECK (type IN ('checkout.paid', 'checkout.expired', 'checkout.refunded'));
