-- Reverses 0003_gift_channels.up.sql.
DROP TABLE IF EXISTS gift_accounts;
DROP TABLE IF EXISTS gift_cards;
ALTER TABLE gifts DROP COLUMN IF EXISTS sender_name;
ALTER TABLE gifts DROP COLUMN IF EXISTS sender_ref;
