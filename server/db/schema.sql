-- Scenex AI schema for PostgreSQL (Amazon RDS).
-- Mirrors the collections in server/data/db.json. Run once on an empty database:
--   psql "host=<endpoint> user=postgres dbname=postgres sslmode=require" -f db/schema.sql

BEGIN;

CREATE TABLE IF NOT EXISTS companies (
  id               text PRIMARY KEY,
  name             text NOT NULL,
  products         text NOT NULL DEFAULT '',
  brand_voice      text NOT NULL DEFAULT '',
  target_audience  text NOT NULL DEFAULT '',
  active           boolean NOT NULL DEFAULT true,
  auto_post_allowed boolean NOT NULL DEFAULT false,
  auto_post        jsonb NOT NULL DEFAULT '{"enabled": false, "targets": []}'::jsonb,
  anthropic_key_enc  text,
  anthropic_key_hint text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS users (
  id          text PRIMARY KEY,
  company_id  text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  email       text NOT NULL,
  name        text NOT NULL DEFAULT '',
  role        text NOT NULL DEFAULT 'customer',
  active      boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT false, -- true after an admin sets a temporary password
  password    text NOT NULL,           -- hashed by auth.js hashPassword(), never plain text
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (email)
);
CREATE INDEX IF NOT EXISTS users_company_idx ON users(company_id);

-- db.json calls this field "userId"; here it is user_id.
CREATE TABLE IF NOT EXISTS sessions (
  token      text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires    timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS chats (
  id          text PRIMARY KEY,
  company_id  text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id     text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       text NOT NULL DEFAULT 'New chat',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chats_company_idx ON chats(company_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id          text PRIMARY KEY,
  chat_id     text NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  content     text NOT NULL,
  provider    text,
  status      text,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS messages_chat_idx ON messages(chat_id, created_at);

-- One row per plugin per company. values holds app_id, app_secret, verify_token (encrypted by crypto.js).
CREATE TABLE IF NOT EXISTS plugin_configs (
  company_id  text NOT NULL,              -- 'platform' for app-wide settings, otherwise a company id
  plugin_id   text NOT NULL,
  values      jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, plugin_id)
);

-- Connected social accounts. token_enc is AES-256-GCM encrypted by crypto.js.
CREATE TABLE IF NOT EXISTS plugin_connections (
  id            text PRIMARY KEY,
  company_id    text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  plugin_id     text NOT NULL,
  external_id   text NOT NULL,
  name          text NOT NULL DEFAULT '',
  token_enc     text NOT NULL,
  expires_at    timestamptz,
  connected_at  timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz,
  UNIQUE (company_id, plugin_id, external_id)
);

CREATE TABLE IF NOT EXISTS drafts (
  id          text PRIMARY KEY,
  company_id  text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  text        text NOT NULL DEFAULT '',
  source      text NOT NULL DEFAULT 'idea',
  publications jsonb NOT NULL DEFAULT '[]'::jsonb,
  errors       jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS drafts_company_idx ON drafts(company_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS briefings (
  id          text PRIMARY KEY,
  company_id  text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind        text NOT NULL,
  title       text NOT NULL,
  content     text NOT NULL DEFAULT '',
  posts       jsonb NOT NULL DEFAULT '[]'::jsonb,
  provider    text,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS briefings_company_idx ON briefings(company_id, created_at DESC);

-- Scheduled jobs: daily_briefing, weekly_review, content_ideas.
CREATE TABLE IF NOT EXISTS scheduled (
  id           text PRIMARY KEY,
  company_id   text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  kind         text NOT NULL CHECK (kind IN ('daily_briefing', 'weekly_review', 'content_ideas')),
  enabled      boolean NOT NULL DEFAULT true,
  frequency    text NOT NULL,
  hour         smallint NOT NULL CHECK (hour BETWEEN 0 AND 23),
  weekday      jsonb,                  -- kept as jsonb because db.json stores it as an object or null
  last_run_at  timestamptz,
  next_run_at  timestamptz,
  last_error   text,
  note         text,
  UNIQUE (company_id, kind)
);

-- Facebook pages: the db.json key exists but nothing writes to it yet. Create when the feature is built.

COMMIT;
