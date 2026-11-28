DROP INDEX IF EXISTS gift_accounts_credential_idx;
ALTER TABLE gift_accounts DROP COLUMN IF EXISTS credential_id;
