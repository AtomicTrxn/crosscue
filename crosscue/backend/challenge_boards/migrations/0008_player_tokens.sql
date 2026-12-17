-- Per-device auth tokens. Previously each player had exactly one token
-- (players.auth_token_hash), so restoring the synced recovery bundle on a
-- second device silently revoked the first device's token, leaving it stuck
-- on 401s. Each restore now adds a token here instead of replacing one.
--
-- players.auth_token_hash is kept (not null, still written) and always holds
-- the newest token, so a Worker deployed before or after this migration keeps
-- authenticating every player. Additive and backward-compatible.
create table if not exists player_tokens (
  token_hash text primary key,
  player_id text not null references players(id),
  created_at text not null
);

create index if not exists idx_player_tokens_player_created
  on player_tokens(player_id, created_at);

insert or ignore into player_tokens (token_hash, player_id, created_at)
  select auth_token_hash, id, last_seen_at
  from players
  where deleted_at is null and auth_token_hash != '';
