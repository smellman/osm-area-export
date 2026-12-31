import { exportParamsSchema, type ExportParams } from './export-params';
import type { SessionUser } from '../types';

export type SavedExport = {
  id: string;
  name: string;
  params: ExportParams;
  createdAt: string;
  lastDownloadedAt: string | null;
};

type ExportRow = {
  id: string;
  name: string;
  params: string;
  created_at: string;
  last_downloaded_at: string | null;
};

function toSavedExport(row: ExportRow): SavedExport {
  return {
    id: row.id,
    name: row.name,
    // Re-validate so old rows can't feed an unexpected shape into the query builder.
    params: exportParamsSchema.parse(JSON.parse(row.params)),
    createdAt: row.created_at,
    lastDownloadedAt: row.last_downloaded_at,
  };
}

export async function upsertUser(db: D1Database, user: SessionUser): Promise<void> {
  await db
    .prepare(
      `INSERT INTO users (id, display_name) VALUES (?1, ?2)
       ON CONFLICT (id) DO UPDATE SET display_name = excluded.display_name,
         last_login_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
    )
    .bind(user.id, user.displayName)
    .run();
}

export async function listExports(db: D1Database, userId: number): Promise<SavedExport[]> {
  const { results } = await db
    .prepare(
      `SELECT id, name, params, created_at, last_downloaded_at FROM exports
       WHERE user_id = ?1 ORDER BY created_at DESC LIMIT 200`,
    )
    .bind(userId)
    .all<ExportRow>();
  return results.map(toSavedExport);
}

export async function getExport(db: D1Database, userId: number, id: string): Promise<SavedExport | null> {
  // Always filter by user_id: one user must never read another user's export by guessing its id.
  const row = await db
    .prepare(
      `SELECT id, name, params, created_at, last_downloaded_at FROM exports WHERE id = ?1 AND user_id = ?2`,
    )
    .bind(id, userId)
    .first<ExportRow>();
  return row ? toSavedExport(row) : null;
}

export async function createExport(
  db: D1Database,
  userId: number,
  name: string,
  params: ExportParams,
): Promise<SavedExport> {
  const id = crypto.randomUUID();
  const row = await db
    .prepare(
      `INSERT INTO exports (id, user_id, name, params) VALUES (?1, ?2, ?3, ?4)
       RETURNING id, name, params, created_at, last_downloaded_at`,
    )
    .bind(id, userId, name, JSON.stringify(params))
    .first<ExportRow>();
  if (!row) throw new Error('Failed to save export');
  return toSavedExport(row);
}

export async function deleteExport(db: D1Database, userId: number, id: string): Promise<boolean> {
  const result = await db.prepare(`DELETE FROM exports WHERE id = ?1 AND user_id = ?2`).bind(id, userId).run();
  return result.meta.changes > 0;
}

export async function markDownloaded(db: D1Database, userId: number, id: string): Promise<boolean> {
  const result = await db
    .prepare(
      `UPDATE exports SET last_downloaded_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?1 AND user_id = ?2`,
    )
    .bind(id, userId)
    .run();
  return result.meta.changes > 0;
}
