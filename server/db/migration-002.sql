-- Adds the fields the app uses that were missing from schema.sql, and aligns defaults with the code.
-- Safe to run more than once.
BEGIN;

ALTER TABLE companies ADD COLUMN IF NOT EXISTS anthropic_key_enc text;     -- AES-256-GCM encrypted by crypto.js
ALTER TABLE companies ADD COLUMN IF NOT EXISTS anthropic_key_hint text;    -- last 4 characters, shown to admins
ALTER TABLE companies ADD COLUMN IF NOT EXISTS auto_post jsonb NOT NULL DEFAULT '{"enabled": false, "targets": []}'::jsonb;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS provider text;               -- 'local' or 'claude'
ALTER TABLE messages ADD COLUMN IF NOT EXISTS status text;                 -- 'pending', 'done' or 'error'
ALTER TABLE messages ADD COLUMN IF NOT EXISTS error text;

ALTER TABLE scheduled ADD COLUMN IF NOT EXISTS note text;

-- The code uses 'customer' for new logins; the first login is made 'admin' at server start.
ALTER TABLE users ALTER COLUMN role SET DEFAULT 'customer';
UPDATE users SET role = 'customer' WHERE role = 'member';

-- Drafts use the sources 'idea', 'auto', 'chat' and 'manual'.
ALTER TABLE drafts DROP CONSTRAINT IF EXISTS drafts_source_check;

-- Platform-wide plugin settings use company_id = 'platform', which is not a company.
ALTER TABLE plugin_configs DROP CONSTRAINT IF EXISTS plugin_configs_company_id_fkey;
UPDATE plugin_configs SET company_id = 'platform'
  WHERE company_id <> 'platform' AND company_id IN (SELECT id FROM companies);

COMMIT;
