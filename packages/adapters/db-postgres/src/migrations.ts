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
];
