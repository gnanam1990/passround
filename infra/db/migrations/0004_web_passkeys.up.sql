-- M07b: web sign-in finds a linked account by its passkey credential id (one credential per linked chat user).
ALTER TABLE gift_accounts
  ADD COLUMN credential_id text CHECK (credential_id IS NULL OR (credential_id ~ '^[A-Za-z0-9_-]+$' AND char_length(credential_id) BETWEEN 16 AND 1024));
CREATE UNIQUE INDEX gift_accounts_credential_idx ON gift_accounts (tenant_id, credential_id)
  WHERE credential_id IS NOT NULL;
