-- ---- 0003_gift_channels
-- M06: what the chat adapters need around gifts. The sender's chat reference (for DM notices), the posted gift card
-- per chat (edited in place as slots close), and the link from a chat user to their passkey account.

ALTER TABLE gifts ADD COLUMN sender_ref text CHECK (sender_ref IS NULL OR char_length(sender_ref) <= 128);
ALTER TABLE gifts ADD COLUMN sender_name text CHECK (sender_name IS NULL OR char_length(sender_name) <= 64);

CREATE TABLE gift_cards (
  tenant_id uuid NOT NULL,
  gift_id text NOT NULL,
  chat_ref text NOT NULL,
  message_id bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, gift_id, chat_ref),
  FOREIGN KEY (tenant_id, gift_id) REFERENCES gifts (tenant_id, gift_id)
);

CREATE TABLE gift_accounts (
  tenant_id uuid NOT NULL REFERENCES tenants (tenant_id),
  channel text NOT NULL CHECK (channel IN ('telegram', 'discord', 'slack', 'line', 'web')),
  platform_user_id text NOT NULL CHECK (char_length(platform_user_id) BETWEEN 1 AND 128),
  account text NOT NULL CHECK (account ~ '^0x[0-9a-fA-F]{40}$'),
  qx text NOT NULL CHECK (qx ~ '^0x[0-9a-fA-F]{64}$'),
  qy text NOT NULL CHECK (qy ~ '^0x[0-9a-fA-F]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, channel, platform_user_id)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['gift_cards', 'gift_accounts']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I TO passround_app USING (tenant_id = passround_current_tenant()) WITH CHECK (tenant_id = passround_current_tenant())', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO passround_app', t);
  END LOOP;
END $$;
