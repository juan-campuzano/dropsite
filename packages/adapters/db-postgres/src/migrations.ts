/**
 * Schema migrations for the dropsite registry. Append new migrations; never
 * edit one that has shipped. `migrate` runs them on server start under an
 * advisory lock, so several servers starting at once apply each one once.
 */
export const MIGRATIONS: ReadonlyArray<{
  version: number;
  name: string;
  sql: string;
}> = [
  {
    version: 1,
    name: "registry",
    sql: `
CREATE TABLE users (
  id          text PRIMARY KEY,
  email       text NOT NULL,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

-- Only the SHA-256 of each token is stored (spec/milestone-1/authentication.md).
CREATE TABLE access_tokens (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash    text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  label         text,
  created_at    timestamptz NOT NULL,
  last_used_at  timestamptz,
  revoked_at    timestamptz
);
CREATE INDEX access_tokens_user_id_idx ON access_tokens (user_id);

-- One row per incarnation of a name. A deleted row is the cooldown tombstone.
CREATE TABLE sites (
  key               bigserial PRIMARY KEY,
  name              text NOT NULL,
  owner_id          text NOT NULL REFERENCES users (id),
  visibility        text NOT NULL CHECK (visibility IN ('private', 'signed-in', 'public')),
  created_at        timestamptz NOT NULL,
  live_deploy_id    text,
  last_deployed_at  timestamptz,
  deleted_at        timestamptz,
  cooldown_until    timestamptz
);
CREATE UNIQUE INDEX sites_live_name_key ON sites (name) WHERE deleted_at IS NULL;
CREATE INDEX sites_deleted_name_idx ON sites (name, cooldown_until) WHERE deleted_at IS NOT NULL;
CREATE INDEX sites_owner_idx ON sites (owner_id) WHERE deleted_at IS NULL;

CREATE TABLE deploys (
  seq           bigserial PRIMARY KEY,
  id            text NOT NULL UNIQUE,
  site_key      bigint NOT NULL REFERENCES sites (key) ON DELETE CASCADE,
  status        text NOT NULL CHECK (status IN ('pending', 'finalized', 'superseded', 'expired')),
  created_by    text NOT NULL,
  created_at    timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  finalized_at  timestamptz,
  files         jsonb NOT NULL
);
CREATE INDEX deploys_site_seq_idx ON deploys (site_key, seq DESC);
-- A site has at most one pending deploy.
CREATE UNIQUE INDEX deploys_one_pending_key ON deploys (site_key) WHERE status = 'pending';

CREATE TABLE rate_limits (
  key             text NOT NULL,
  window_seconds  integer NOT NULL,
  window_start    bigint NOT NULL,
  count           integer NOT NULL,
  PRIMARY KEY (key, window_seconds, window_start)
);
`,
  },
  {
    version: 2,
    name: "milestone 2 registry",
    sql: `
-- One id per incarnation of a name (spec/milestone-2/README.md).
ALTER TABLE sites
  ADD COLUMN id text NOT NULL DEFAULT ('site_' || replace(gen_random_uuid()::text, '-', ''));
CREATE UNIQUE INDEX sites_id_key ON sites (id);

-- Personal and CLI tokens (spec/milestone-2/tokens-and-cli-login.md).
ALTER TABLE access_tokens
  ADD COLUMN kind text NOT NULL DEFAULT 'pat' CHECK (kind IN ('pat', 'cli')),
  ADD COLUMN expires_at timestamptz;

CREATE TABLE site_invites (
  site_id     text NOT NULL REFERENCES sites (id),
  email       text NOT NULL CHECK (email = lower(email)),
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (site_id, email)
);

CREATE TABLE site_consents (
  user_id     text NOT NULL,
  site_id     text NOT NULL REFERENCES sites (id),
  created_at  timestamptz NOT NULL,
  PRIMARY KEY (user_id, site_id)
);

-- One-time codes of the site sign-in flow, stored as hashes.
CREATE TABLE authorization_codes (
  code_hash       text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  user_id         text NOT NULL,
  site_id         text NOT NULL,
  site            text NOT NULL,
  code_challenge  text NOT NULL,
  redirect_uri    text NOT NULL,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz
);

-- Device-code flow for the CLI, device codes stored as hashes.
CREATE TABLE device_codes (
  device_code_hash  text PRIMARY KEY CHECK (device_code_hash ~ '^[0-9a-f]{64}$'),
  user_code         text NOT NULL,
  client_name       text,
  created_at        timestamptz NOT NULL,
  expires_at        timestamptz NOT NULL,
  interval_seconds  integer NOT NULL,
  decision          text CHECK (decision IN ('approved', 'denied')),
  decided_user_id   text,
  last_polled_at    timestamptz,
  used_at           timestamptz
);
CREATE INDEX device_codes_user_code_idx ON device_codes (user_code);
`,
  },
  {
    version: 3,
    name: "auth tables (Better Auth)",
    sql: `
-- Users move to the Auth adapter (spec/milestone-2/accounts.md). The users
-- table stays shared: Better Auth reads and writes it, and the registry
-- refers to it.
ALTER TABLE users
  ADD COLUMN email_verified boolean NOT NULL DEFAULT false,
  ADD COLUMN image text,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN can_publish boolean NOT NULL DEFAULT false;
ALTER TABLE users ALTER COLUMN created_at SET DEFAULT CURRENT_TIMESTAMP;
-- Milestone 1 users were created by the operator: verified publishers.
UPDATE users SET email_verified = true, can_publish = true, email = lower(email);

CREATE TABLE auth_sessions (
  id          text PRIMARY KEY,
  expires_at  timestamptz NOT NULL,
  token       text NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  timestamptz NOT NULL,
  ip_address  text,
  user_agent  text,
  user_id     text NOT NULL REFERENCES users (id) ON DELETE CASCADE
);
CREATE INDEX auth_sessions_user_id_idx ON auth_sessions (user_id);

CREATE TABLE auth_accounts (
  id                        text PRIMARY KEY,
  account_id                text NOT NULL,
  provider_id               text NOT NULL,
  user_id                   text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  access_token              text,
  refresh_token             text,
  id_token                  text,
  access_token_expires_at   timestamptz,
  refresh_token_expires_at  timestamptz,
  scope                     text,
  password                  text,
  created_at                timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at                timestamptz NOT NULL
);
CREATE INDEX auth_accounts_user_id_idx ON auth_accounts (user_id);

CREATE TABLE auth_verifications (
  id          text PRIMARY KEY,
  identifier  text NOT NULL,
  value       text NOT NULL,
  expires_at  timestamptz NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX auth_verifications_identifier_idx ON auth_verifications (identifier);
`,
  },
  {
    version: 4,
    name: "documents with row-level security",
    sql: `
-- The role every data call runs as (SET LOCAL ROLE): no BYPASSRLS, no login.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dropsite_data') THEN
    BEGIN
      CREATE ROLE dropsite_data NOLOGIN NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
    END;
  END IF;
  IF NOT pg_has_role(current_user, 'dropsite_data', 'MEMBER') THEN
    EXECUTE format('GRANT dropsite_data TO %I', current_user);
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO dropsite_data', current_schema());
END
$$;

CREATE TABLE documents (
  site_id     text NOT NULL,
  id          text COLLATE "C" NOT NULL,
  collection  text NOT NULL,
  owner_id    text NOT NULL,
  visibility  text NOT NULL CHECK (visibility IN ('site', 'owner')),
  data        jsonb NOT NULL,
  created_at  timestamptz NOT NULL,
  updated_at  timestamptz NOT NULL,
  PRIMARY KEY (site_id, id)
);
CREATE INDEX documents_listing_idx ON documents (site_id, collection, created_at, id);

-- Document counts per collection, kept in the same transaction as each write,
-- so limits count every document of the site, including owner documents the
-- caller cannot read.
CREATE TABLE collections (
  site_id         text NOT NULL,
  name            text COLLATE "C" NOT NULL,
  document_count  integer NOT NULL CHECK (document_count >= 0),
  PRIMARY KEY (site_id, name)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON documents, collections TO dropsite_data;

ALTER TABLE documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE documents FORCE ROW LEVEL SECURITY;
ALTER TABLE collections ENABLE ROW LEVEL SECURITY;
ALTER TABLE collections FORCE ROW LEVEL SECURITY;

-- A row is visible only to its own site; an owner document also needs its
-- owner or the site owner. Writes may only target the caller's site.
CREATE POLICY documents_isolation ON documents
  USING (
    site_id = current_setting('dropsite.site_id', true)
    AND (
      visibility = 'site'
      OR owner_id = current_setting('dropsite.user_id', true)
      OR current_setting('dropsite.site_owner', true) = 'true'
    )
  )
  WITH CHECK (site_id = current_setting('dropsite.site_id', true));

CREATE POLICY collections_isolation ON collections
  USING (site_id = current_setting('dropsite.site_id', true))
  WITH CHECK (site_id = current_setting('dropsite.site_id', true));
`,
  },
  {
    version: 5,
    name: "user file records with row-level security",
    sql: `
-- Expiring pending uploads is the one job that spans sites. It runs as its own
-- role, which no policy lets see anything but pending file records.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dropsite_maintenance') THEN
    BEGIN
      CREATE ROLE dropsite_maintenance NOLOGIN NOBYPASSRLS;
    EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;
    END;
  END IF;
  IF NOT pg_has_role(current_user, 'dropsite_maintenance', 'MEMBER') THEN
    EXECUTE format('GRANT dropsite_maintenance TO %I', current_user);
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO dropsite_maintenance', current_schema());
END
$$;

CREATE TABLE files (
  site_id       text NOT NULL,
  id            text COLLATE "C" NOT NULL,
  site          text NOT NULL,
  name          text NOT NULL,
  size          bigint NOT NULL CHECK (size >= 0),
  content_type  text NOT NULL,
  sha256        text NOT NULL,
  owner_id      text NOT NULL,
  status        text NOT NULL CHECK (status IN ('pending', 'ready')),
  created_at    timestamptz NOT NULL,
  PRIMARY KEY (site_id, id)
);
CREATE INDEX files_listing_idx ON files (site_id, status, created_at, id);
CREATE INDEX files_pending_idx ON files (created_at) WHERE status = 'pending';

GRANT SELECT, INSERT, UPDATE, DELETE ON files TO dropsite_data;
GRANT SELECT, DELETE ON files TO dropsite_maintenance;

ALTER TABLE files ENABLE ROW LEVEL SECURITY;
ALTER TABLE files FORCE ROW LEVEL SECURITY;

CREATE POLICY files_isolation ON files
  USING (site_id = current_setting('dropsite.site_id', true))
  WITH CHECK (site_id = current_setting('dropsite.site_id', true));

CREATE POLICY files_expiry ON files FOR ALL TO dropsite_maintenance
  USING (status = 'pending')
  WITH CHECK (false);
`,
  },
  {
    version: 6,
    name: "ai switch and token usage",
    sql: `
ALTER TABLE sites ADD COLUMN ai boolean NOT NULL DEFAULT false;

-- Tokens counted per UTC day: by each user on each site, and in total.
CREATE TABLE ai_usage (
  day      date NOT NULL,
  site_id  text NOT NULL,
  user_id  text NOT NULL,
  tokens   bigint NOT NULL CHECK (tokens >= 0),
  PRIMARY KEY (day, site_id, user_id)
);
CREATE TABLE ai_instance_usage (
  day     date PRIMARY KEY,
  tokens  bigint NOT NULL CHECK (tokens >= 0)
);
`,
  },
  {
    version: 7,
    name: "realtime epoch",
    sql: `
ALTER TABLE sites ADD COLUMN realtime_epoch integer NOT NULL DEFAULT 0;
`,
  },
  {
    version: 8,
    name: "app sign-in and archive deploys",
    sql: `
ALTER TABLE access_tokens DROP CONSTRAINT access_tokens_kind_check;
ALTER TABLE access_tokens
  ADD CONSTRAINT access_tokens_kind_check CHECK (kind IN ('pat', 'cli', 'app'));

CREATE TABLE app_codes (
  code_hash       text PRIMARY KEY,
  user_id         text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  code_challenge  text NOT NULL,
  client_name     text NOT NULL,
  expires_at      timestamptz NOT NULL
);

ALTER TABLE deploys ADD COLUMN archive_hash text, ADD COLUMN archive_size bigint;
`,
  },
];
