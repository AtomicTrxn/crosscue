// Player identity: bootstrap, restore, profile, avatar, auth, deletion.

import { deleteAvatarObjects, storeAvatarPhoto } from "./avatars.ts";
import { ApiError, readBody } from "./http.ts";
import { boardDepartureStatements, requireActiveBoardMember } from "./membership.ts";
import type { Auth, Env, JsonValue, PlayerRow } from "./types.ts";
import { randomSecret, sha256, utcNow } from "./util.ts";
import { dataUrlForAvatar, validateDisplayName, validateRequiredString } from "./validation.ts";

// last_seen_at only needs day-level resolution; refreshing it at most hourly
// avoids one D1 write per authenticated request.
export const lastSeenRefreshMs = 60 * 60 * 1000;

// Live auth tokens kept per player (one per device that restored). Older ones
// are pruned on restore; a pruned device recovers by restoring again.
export const maxTokensPerPlayer = 10;

export async function requireAuth(request: Request, env: Env): Promise<Auth> {
  const auth = request.headers.get("authorization") ?? "";
  const token = auth.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) throw new ApiError(401, "unauthorized", "Missing auth token.");
  const tokenHash = await sha256(token);
  const player =
    (await env.DB.prepare(
      `select p.id, p.display_name, p.avatar_kind, p.avatar_silhouette_look,
              p.avatar_photo_url, p.last_seen_at
       from player_tokens t
       join players p on p.id = t.player_id
       where t.token_hash = ? and p.deleted_at is null`,
    )
      .bind(tokenHash)
      .first<PlayerRow & { last_seen_at: string | null }>()) ??
    (await legacyTokenPlayer(env, tokenHash));
  if (!player) throw new ApiError(401, "unauthorized", "Invalid auth token.");
  const lastSeen = player.last_seen_at ? Date.parse(player.last_seen_at) : 0;
  if (!Number.isFinite(lastSeen) || Date.now() - lastSeen > lastSeenRefreshMs) {
    await env.DB.prepare("update players set last_seen_at = ? where id = ?")
      .bind(utcNow(), player.id)
      .run();
  }
  return { player, tokenHash };
}

// Tokens issued by a Worker that predates player_tokens (or by the old Worker
// between migration 0008 and this deploy) live only in players.auth_token_hash.
// Accept them and copy them into player_tokens so later lookups hit the table.
async function legacyTokenPlayer(
  env: Env,
  tokenHash: string,
): Promise<(PlayerRow & { last_seen_at: string | null }) | null> {
  const player = await env.DB.prepare(
    `select id, display_name, avatar_kind, avatar_silhouette_look,
            avatar_photo_url, last_seen_at
     from players
     where auth_token_hash = ? and deleted_at is null`,
  )
    .bind(tokenHash)
    .first<PlayerRow & { last_seen_at: string | null }>();
  if (!player) return null;
  await env.DB.prepare(
    `insert or ignore into player_tokens (token_hash, player_id, created_at)
     values (?, ?, ?)`,
  )
    .bind(tokenHash, player.id, utcNow())
    .run();
  return player;
}

export async function getPlayerById(env: Env, playerId: string): Promise<PlayerRow> {
  const player = await env.DB.prepare(
    `select id, display_name, avatar_kind, avatar_silhouette_look,
            avatar_photo_url
     from players
     where id = ? and deleted_at is null`,
  )
    .bind(playerId)
    .first<PlayerRow>();
  if (!player) throw new ApiError(404, "player_not_found", "Player not found.");
  return player;
}

export function serializePlayer(player: PlayerRow, isMe = true): JsonValue {
  return {
    id: player.id,
    displayName: player.display_name,
    isMe,
    avatar: {
      kind: player.avatar_kind,
      silhouetteLook: player.avatar_silhouette_look,
      photoUrl: player.avatar_photo_url,
    },
  };
}

export async function bootstrapPlayer(
  request: Request,
  env: Env,
): Promise<JsonValue> {
  const body = await readBody(request);
  const displayName = validateDisplayName(
    typeof body.displayName === "string" ? body.displayName : "Player",
  );
  const playerId = crypto.randomUUID();
  const token = randomSecret();
  const tokenHash = await sha256(token);
  const recoverySecret = randomSecret();
  const recoveryHash = await sha256(recoverySecret);
  const now = utcNow();

  await env.DB.batch([
    env.DB.prepare(
      `insert into players (
        id, display_name, auth_token_hash, recovery_secret_hash,
        created_at, last_seen_at
      ) values (?, ?, ?, ?, ?, ?)`,
    ).bind(playerId, displayName, tokenHash, recoveryHash, now, now),
    env.DB.prepare(
      `insert into player_tokens (token_hash, player_id, created_at)
       values (?, ?, ?)`,
    ).bind(tokenHash, playerId, now),
  ]);

  const player = await getPlayerById(env, playerId);
  return {
    player: serializePlayer(player),
    authToken: token,
    recoverySecret,
  };
}

export async function restorePlayer(
  request: Request,
  env: Env,
): Promise<JsonValue> {
  const body = await readBody(request);
  const playerId = validateRequiredString(body.playerId, "restore_failed", 80);
  const recoverySecret = validateRequiredString(
    body.recoverySecret,
    "restore_failed",
    200,
  );
  const recoveryHash = await sha256(recoverySecret);
  const match = await env.DB.prepare(
    `select id from players
     where id = ? and recovery_secret_hash = ? and deleted_at is null`,
  )
    .bind(playerId, recoveryHash)
    .first<{ id: string }>();
  if (!match) {
    throw new ApiError(
      401,
      "restore_failed",
      "Could not restore this player.",
    );
  }

  // Issue a fresh token for this device. Other devices' tokens stay valid:
  // the recovery bundle syncs to every device, so revoking here would lock out
  // whichever device restored first. Only the newest few are kept.
  // players.auth_token_hash tracks the newest token for the legacy lookup.
  const token = randomSecret();
  const tokenHash = await sha256(token);
  const now = utcNow();
  await env.DB.batch([
    env.DB.prepare(
      `insert into player_tokens (token_hash, player_id, created_at)
       values (?, ?, ?)`,
    ).bind(tokenHash, playerId, now),
    env.DB.prepare(
      "update players set auth_token_hash = ?, last_seen_at = ? where id = ?",
    ).bind(tokenHash, now, playerId),
    env.DB.prepare(
      `delete from player_tokens
       where player_id = ?
         and token_hash not in (
           select token_hash from player_tokens
           where player_id = ?
           order by created_at desc, rowid desc
           limit ?
         )`,
    ).bind(playerId, playerId, maxTokensPerPlayer),
  ]);

  const player = await getPlayerById(env, playerId);
  return { player: serializePlayer(player), authToken: token };
}

export async function rotateRecovery(env: Env, auth: Auth): Promise<JsonValue> {
  const recoverySecret = randomSecret();
  const recoveryHash = await sha256(recoverySecret);
  const now = utcNow();
  await env.DB.prepare(
    `update players
     set recovery_secret_hash = ?, recovery_secret_rotated_at = ?
     where id = ?`,
  )
    .bind(recoveryHash, now, auth.player.id)
    .run();
  return { recoverySecret, rotatedAt: now };
}

export async function deletePlayer(env: Env, auth: Auth): Promise<JsonValue> {
  const playerId = auth.player.id;
  const now = utcNow();

  // Leave every active board, recording events and emptying boards as we go.
  const activeBoards = await env.DB.prepare(
    "select board_id from memberships where player_id = ? and left_at is null",
  )
    .bind(playerId)
    .all<{ board_id: string }>();

  // Five active boards max. Each departure contributes at most five
  // statements, then account cleanup adds four: 29 statements worst-case.
  const deleteStatements: D1PreparedStatement[] = [];
  for (const { board_id } of activeBoards.results ?? []) {
    const board = await requireActiveBoardMember(env, playerId, board_id);
    deleteStatements.push(
      ...boardDepartureStatements(env, board, playerId, now).statements,
    );
  }

  // Board departures, result deletion, anonymization, and credential
  // revocation commit or roll back as one request-level D1 transaction.
  deleteStatements.push(
    env.DB.prepare("delete from challenge_results where player_id = ?").bind(
      playerId,
    ),
    env.DB.prepare(
      "update memberships set display_name = 'Deleted' where player_id = ?",
    ).bind(playerId),
    env.DB.prepare("delete from player_tokens where player_id = ?").bind(
      playerId,
    ),
    env.DB.prepare(
      `update players
       set deleted_at = ?, display_name = 'Deleted',
           auth_token_hash = '', recovery_secret_hash = null,
           avatar_photo_url = null
       where id = ?`,
    ).bind(now, playerId),
  );
  await env.DB.batch(deleteStatements);

  // Remove any stored avatar objects (no-op when R2 is unbound).
  if (env.AVATARS) {
    await deleteAvatarObjects(env.AVATARS, playerId);
  }

  return { ok: true };
}

export async function updatePlayer(
  request: Request,
  env: Env,
  auth: Auth,
): Promise<JsonValue> {
  const body = await readBody(request);
  const displayName = validateDisplayName(body.displayName);
  const now = utcNow();
  await env.DB.batch([
    env.DB.prepare(
      "update players set display_name = ?, last_seen_at = ? where id = ?",
    ).bind(displayName, now, auth.player.id),
    env.DB.prepare(
      `update memberships
       set display_name = ?
       where player_id = ? and left_at is null`,
    ).bind(displayName, auth.player.id),
  ]);
  const player = await getPlayerById(env, auth.player.id);
  return { player: serializePlayer(player) };
}

export async function updateAvatar(
  request: Request,
  env: Env,
  auth: Auth,
): Promise<JsonValue> {
  const body = await readBody(request);
  const kind =
    body.kind === "photo"
      ? "photo"
      : body.kind === "silhouette"
        ? "silhouette"
        : "initials";
  const look =
    typeof body.silhouetteLook === "number"
      ? Math.min(10, Math.max(1, Math.trunc(body.silhouetteLook)))
      : 1;
  let photoUrl: string | null = null;
  if (kind === "photo" && typeof body.photoPngBase64 === "string") {
    // R2 by-reference when the bucket is bound; inline data URL otherwise.
    photoUrl = env.AVATARS
      ? await storeAvatarPhoto(
          env.AVATARS,
          request,
          auth.player.id,
          body.photoPngBase64,
        )
      : dataUrlForAvatar(body.photoPngBase64);
  } else if (env.AVATARS) {
    // Switched away from a photo — drop any now-orphaned stored object(s).
    await deleteAvatarObjects(env.AVATARS, auth.player.id);
  }
  await env.DB.prepare(
    `update players
     set avatar_kind = ?, avatar_silhouette_look = ?, avatar_photo_url = ?
     where id = ?`,
  )
    .bind(kind, look, photoUrl, auth.player.id)
    .run();
  const player = await getPlayerById(env, auth.player.id);
  return { player: serializePlayer(player) };
}
