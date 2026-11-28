-- Reverses 0001_schema.up.sql: the original down migrations, newest first.

-- ---- 0043_checkout_refunded_event
-- DR-0066 follow-up
DELETE FROM checkout_events WHERE type = 'checkout.refunded';
ALTER TABLE checkout_events DROP CONSTRAINT IF EXISTS checkout_events_type_check;
ALTER TABLE checkout_events ADD CONSTRAINT checkout_events_type_check
  CHECK (type IN ('checkout.paid', 'checkout.expired'));

-- ---- 0042_checkout_cctp
-- DR-0070
DROP TABLE IF EXISTS checkout_cctp_payments;
ALTER TABLE checkout_sessions DROP COLUMN IF EXISTS received_minor;
ALTER TABLE checkout_sessions DROP CONSTRAINT IF EXISTS checkout_sessions_paid;
ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_paid
  CHECK (state <> 'PAID' OR (paid_at IS NOT NULL AND (intent_id IS NOT NULL OR paid_with = 'WALLET')));
ALTER TABLE checkout_sessions DROP CONSTRAINT IF EXISTS checkout_sessions_paid_with_check;
ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_paid_with_check
  CHECK (paid_with IS NULL OR paid_with IN ('PASSKEY', 'WALLET'));

-- ---- 0041_checkout_wallet
-- DR-0068
DROP TABLE IF EXISTS checkout_wallet_payments;
ALTER TABLE checkout_sessions DROP CONSTRAINT IF EXISTS checkout_sessions_paid;
ALTER TABLE checkout_sessions DROP COLUMN IF EXISTS paid_with;
ALTER TABLE checkout_sessions ADD CONSTRAINT checkout_sessions_check
  CHECK (state <> 'PAID' OR (intent_id IS NOT NULL AND paid_at IS NOT NULL));

-- ---- 0040_chain_transfers
-- DR-0067
DROP TABLE IF EXISTS chain_transfer_cursors;
DROP TABLE IF EXISTS wallet_chain_transfers;

-- ---- 0039_checkout
-- DR-0066
DROP TABLE IF EXISTS checkout_events;
DROP TABLE IF EXISTS checkout_sessions;
DROP TABLE IF EXISTS checkout_merchants;

-- ---- 0038_gateway
-- DR-0063
DROP TABLE IF EXISTS gateway_transfers;

-- ---- 0037_security_low
-- Security scan 2026-11-26, LOW findings.
DROP TABLE IF EXISTS web_wallet_attempts;
ALTER TABLE wallet_notice_targets DROP COLUMN IF EXISTS mapping_id;
DROP TABLE IF EXISTS email_code_issues;
DELETE FROM email_codes;
ALTER TABLE email_codes DROP COLUMN IF EXISTS requester_digest;
ALTER TABLE email_codes DROP CONSTRAINT email_codes_pkey;
ALTER TABLE email_codes ADD PRIMARY KEY (tenant_id, purpose, email_digest);

-- ---- 0036_web_sign_in
-- DR-0060
DROP TABLE IF EXISTS wallet_notice_targets;
DROP TABLE IF EXISTS email_codes;
DROP TABLE IF EXISTS wallet_emails;
DROP TABLE IF EXISTS web_sign_in_states;
DROP TABLE IF EXISTS web_sessions;

-- ---- 0035_x_chat
-- DR-0059
DROP TABLE IF EXISTS x_chat_secrets;

-- ---- 0034_audit_run2
-- Restores the 0019, 0028 and 0029 shapes. Fails while one burn has rows for several wallets, by design.
ALTER TABLE bridge_transfers DROP CONSTRAINT bridge_transfers_per_wallet;
ALTER TABLE bridge_transfers ADD CONSTRAINT bridge_transfers_tenant_id_src_domain_src_tx_hash_key
  UNIQUE (tenant_id, src_domain, src_tx_hash);
ALTER TABLE wallet_link_codes DROP COLUMN issued_via;
ALTER TABLE x402_payments DROP COLUMN valid_before;

-- ---- 0033_chat_apps
-- Restores the DR-0035 channel lists (fails while any row uses a DR-0053/DR-0054 channel, by design).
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
  (channel = 'WEB' AND channel_code = '\x57423031'::bytea));
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB'));
ALTER TABLE wallet_identities DROP CONSTRAINT wallet_identities_channel_check;
ALTER TABLE wallet_identities ADD CONSTRAINT wallet_identities_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'REDDIT', 'X', 'WEB'));
ALTER TABLE vault_channels DROP CONSTRAINT vault_channels_channel_check;
ALTER TABLE vault_channels ADD CONSTRAINT vault_channels_channel_check
  CHECK (channel IN ('WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM', 'WEB'));

-- ---- 0032_email_invites
-- DR-0051
DROP TABLE IF EXISTS email_invites;

-- ---- 0031_waitlist
-- DR-0050
DROP TABLE IF EXISTS waitlist_emails;

-- ---- 0030_wallet_moves
-- DR-0041
DROP TABLE IF EXISTS wallet_moves;
DROP FUNCTION IF EXISTS passround_wallet_move_final();

-- ---- 0029_x402_agents
-- DR-0040
DROP TABLE IF EXISTS x402_payments;
DROP TABLE IF EXISTS agent_wallets;

-- ---- 0028_bridge_transfers
-- DR-0039
DROP TABLE IF EXISTS bridge_transfers;

-- ---- 0027_web_vault_channel
-- DR-0035
DELETE FROM vault_channels WHERE channel = 'WEB';
ALTER TABLE vault_channels DROP CONSTRAINT vault_channels_channel_check;
ALTER TABLE vault_channels ADD CONSTRAINT vault_channels_channel_check
  CHECK (channel IN ('WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM'));

-- ---- 0026_phone_invites
-- DR-0034
DROP TABLE IF EXISTS phone_invites;

-- ---- 0025_trusted_wallets
-- DR-0033
DROP TABLE IF EXISTS trusted_wallets;

-- ---- 0024_trusted_recipients
-- DR-0033
DROP TABLE IF EXISTS trusted_recipients;

-- ---- 0023_usernames_set_once
-- DR-0032
ALTER TABLE recipients DROP COLUMN IF EXISTS alias_identity_id;
DROP TABLE IF EXISTS proven_usernames;
DROP TRIGGER IF EXISTS usernames_no_truncate ON usernames;
DROP TRIGGER IF EXISTS usernames_set_once ON usernames;
DROP FUNCTION IF EXISTS passround_username_set_once();

-- ---- 0022_wallet_images
-- DR-0027
DROP TABLE IF EXISTS wallet_images;

-- ---- 0021_wallet_profiles
-- DR-0025
DROP TABLE IF EXISTS wallet_profiles;

-- ---- 0020_web_channel
-- Restores the DR-0018 channel lists (fails while any WEB row exists, by design).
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
DROP TABLE IF EXISTS wallet_link_codes;

-- ---- 0018_reddit_x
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
ALTER TABLE wallet_identities DROP CONSTRAINT wallet_identities_channel_check;
ALTER TABLE wallet_identities ADD CONSTRAINT wallet_identities_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS', 'MESSENGER', 'INSTAGRAM'));

-- ---- 0017_vault_channels_v3
DELETE FROM vault_channels WHERE channel IN ('MESSENGER', 'INSTAGRAM');
ALTER TABLE vault_channels DROP CONSTRAINT vault_channels_channel_check;
ALTER TABLE vault_channels ADD CONSTRAINT vault_channels_channel_check
  CHECK (channel IN ('WHATSAPP', 'DISCORD', 'SLACK', 'SMS'));

-- ---- 0016_owner_alerts
ALTER TABLE alerts DROP COLUMN IF EXISTS owner_resolved_notified_at;
ALTER TABLE alerts DROP COLUMN IF EXISTS owner_notified_at;
ALTER TABLE alerts DROP COLUMN IF EXISTS owner_notified_severity;

-- ---- 0015_usernames_one_wallet
DROP TABLE IF EXISTS usernames;
DROP TABLE IF EXISTS wallet_identities;

-- ---- 0014_messenger_instagram
ALTER TABLE adapter_accounts DROP CONSTRAINT adapter_accounts_channel_check;
ALTER TABLE adapter_accounts ADD CONSTRAINT adapter_accounts_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS'));
ALTER TABLE recipients DROP CONSTRAINT recipients_channel_code_check;
ALTER TABLE recipients ADD CONSTRAINT recipients_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_code_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_code_check CHECK (channel_code IN (
  '\x54473031'::bytea, '\x494d3031'::bytea, '\x57413031'::bytea, '\x44433031'::bytea, '\x534c3031'::bytea, '\x534d3031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_matches_code;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_matches_code CHECK (
  (channel = 'TELEGRAM' AND channel_code = '\x54473031'::bytea) OR (channel = 'IMESSAGE' AND channel_code = '\x494d3031'::bytea) OR
  (channel = 'WHATSAPP' AND channel_code = '\x57413031'::bytea) OR (channel = 'DISCORD' AND channel_code = '\x44433031'::bytea) OR
  (channel = 'SLACK' AND channel_code = '\x534c3031'::bytea) OR (channel = 'SMS' AND channel_code = '\x534d3031'::bytea));
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE', 'WHATSAPP', 'DISCORD', 'SLACK', 'SMS'));

-- ---- 0013_vault_channels
DROP TRIGGER IF EXISTS payment_intents_vault_channel ON payment_intents;
DROP FUNCTION IF EXISTS passround_check_vault_channel();
DROP TABLE IF EXISTS vault_channels;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_vault_channel
  CHECK (mode = 3 OR channel IN ('TELEGRAM', 'IMESSAGE'));

-- ---- 0012_more_channels
ALTER TABLE outbox_messages DROP CONSTRAINT outbox_messages_channel_check;
ALTER TABLE outbox_messages ADD CONSTRAINT outbox_messages_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_vault_channel;
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_matches_code;
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_code_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_code_check
  CHECK (channel_code IN ('\x54473031'::bytea, '\x494d3031'::bytea));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_channel_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE'));
ALTER TABLE recipients DROP CONSTRAINT recipients_channel_code_check;
ALTER TABLE recipients ADD CONSTRAINT recipients_channel_code_check
  CHECK (channel_code IN ('\x54473031'::bytea, '\x494d3031'::bytea));
ALTER TABLE adapter_accounts DROP CONSTRAINT adapter_accounts_channel_check;
ALTER TABLE adapter_accounts ADD CONSTRAINT adapter_accounts_channel_check CHECK (channel IN ('TELEGRAM', 'IMESSAGE'));

-- ---- 0011_app_attest_keys
DROP TABLE IF EXISTS app_attest_keys;

-- ---- 0010_direct_address_transfer
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_transfer_names_wallet;
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_recipient_mapping_version_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_recipient_mapping_version_check
  CHECK (recipient_mapping_version >= 1 OR (mode = 2 AND recipient_mapping_version = 0));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_mode_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_mode_check CHECK (mode IN (0, 1, 2));

-- ---- 0009_reserved_payments
ALTER TABLE recipient_invitations DROP CONSTRAINT recipient_invitations_state_check;
ALTER TABLE recipient_invitations ADD CONSTRAINT recipient_invitations_state_check
  CHECK (state IN ('OPEN', 'ACCEPTED', 'INTENT_CREATED', 'EXPIRED', 'DECLINED'));
ALTER TABLE economic_actions DROP CONSTRAINT economic_actions_action_type_check;
ALTER TABLE economic_actions ADD CONSTRAINT economic_actions_action_type_check
  CHECK (action_type IN ('CLAIM', 'REFUND', 'CANCEL'));
DELETE FROM intent_state_transitions WHERE (from_state, to_state) IN (
  ('SUBMITTED', 'RESERVED'), ('UNKNOWN', 'RESERVED'),
  ('RESERVED', 'RELEASABLE'), ('RESERVED', 'REFUNDABLE'),
  ('RELEASABLE', 'CONFIRMED'), ('RELEASABLE', 'REFUNDABLE'));
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_reserve_has_no_wallet;
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_recipient_mapping_version_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_recipient_mapping_version_check
  CHECK (recipient_mapping_version >= 1);
ALTER TABLE payment_intents DROP CONSTRAINT payment_intents_mode_check;
ALTER TABLE payment_intents ADD CONSTRAINT payment_intents_mode_check CHECK (mode IN (0, 1));

-- ---- 0008_invitation_declined
ALTER TABLE recipient_invitations DROP CONSTRAINT recipient_invitations_state_check;
ALTER TABLE recipient_invitations ADD CONSTRAINT recipient_invitations_state_check
  CHECK (state IN ('OPEN', 'ACCEPTED', 'INTENT_CREATED', 'EXPIRED'));

-- ---- 0007_action_retry_after_terminal
DROP INDEX IF EXISTS economic_actions_user_op_hash;
DROP INDEX IF EXISTS economic_actions_live_user_op_hash;
DROP INDEX IF EXISTS economic_actions_live_action_digest;
ALTER TABLE economic_actions ADD CONSTRAINT economic_actions_tenant_id_action_digest_key UNIQUE (tenant_id, action_digest);
ALTER TABLE economic_actions ADD CONSTRAINT economic_actions_tenant_id_user_op_hash_key UNIQUE (tenant_id, user_op_hash);

-- ---- 0006_security_hardening
DROP TABLE IF EXISTS used_challenges;
ALTER TABLE operator_sessions DROP COLUMN IF EXISTS step_up_action;
REVOKE UPDATE (bound_platform_digest) ON recipients FROM passround_app;
ALTER TABLE recipients DROP COLUMN IF EXISTS bound_platform_digest;

-- ---- 0005_operator_console
DROP TABLE IF EXISTS operator_audit, operator_sessions, operators CASCADE;

-- ---- 0004_reconciliation_outbox
DROP TABLE IF EXISTS alerts, outbox_attempts, case_events, reconciliation_cases, cancellation_consents,
  economic_action_events, economic_actions, chain_observations CASCADE;
DROP FUNCTION IF EXISTS economic_actions_guard();
ALTER TABLE outbox_messages DROP COLUMN IF EXISTS lease_expires_at;
ALTER TABLE outbox_messages DROP COLUMN IF EXISTS last_error;
ALTER TABLE outbox_messages DROP COLUMN IF EXISTS kind;
ALTER TABLE submission_attempts DROP COLUMN IF EXISTS evidence;
ALTER TABLE submission_attempts DROP CONSTRAINT IF EXISTS submission_attempts_single;
ALTER TABLE submission_attempts DROP COLUMN IF EXISTS updated_at;
ALTER TABLE submission_attempts DROP COLUMN IF EXISTS lease_expires_at;

-- ---- 0003_approval_binding_policy
DROP TABLE IF EXISTS binding_update_events, binding_updates, recipient_invitations, approvals, passkey_credentials,
  policy_config_events, tenant_policy_state, policy_snapshots CASCADE;
DROP FUNCTION IF EXISTS binding_updates_guard();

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

ALTER TABLE payment_intents DROP COLUMN IF EXISTS delivery_target_id;
-- Rolling back drops version-0 (unlinked) history rows; this is a destructive, documented rollback.
ALTER TABLE recipient_mapping_versions DISABLE TRIGGER recipient_mapping_versions_append_only;
DELETE FROM recipient_mapping_versions WHERE version = 0;
ALTER TABLE recipient_mapping_versions ENABLE TRIGGER recipient_mapping_versions_append_only;
ALTER TABLE recipient_mapping_versions DROP CONSTRAINT recipient_mapping_versions_version_check;
ALTER TABLE recipient_mapping_versions ADD CONSTRAINT recipient_mapping_versions_version_check CHECK (version >= 1);

-- ---- 0002_intent_core
DROP TABLE IF EXISTS lifecycle_events, outbox_messages, submission_attempts, intent_events CASCADE;
ALTER TABLE IF EXISTS channel_events DROP CONSTRAINT IF EXISTS channel_events_tenant_id_intent_id_fkey;
DROP TABLE IF EXISTS payment_intents, intent_state_transitions, channel_event_observations, channel_events,
  recipient_mapping_versions, recipients, encrypted_identities, adapter_accounts, tenants CASCADE;
DROP FUNCTION IF EXISTS payment_intents_event_backed();
DROP FUNCTION IF EXISTS payment_intents_guard();
DROP FUNCTION IF EXISTS passround_forbid_mutation();
DROP FUNCTION IF EXISTS passround_current_tenant();
-- The cluster-wide role passround_app is intentionally retained (shared by other databases).

-- ---- 0001_baseline
DROP TABLE IF EXISTS passround_meta;
