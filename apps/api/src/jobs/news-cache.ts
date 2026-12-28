import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

// Unified news batch ingest and writable-cache / read-only NEWS_DIR image resolution.
export interface IngestNewsBatchOptions { now?: Date | string; }
export interface IngestNewsBatchStats { received: number; inserted: number; updated: number; deduped: number; skipped: number; }
export interface ResolveNewsImageOptions { cacheDir?: string; externalNewsDir?: string; env?: NodeJS.ProcessEnv; }
const ID_RE = /^[A-Za-z0-9._:-]{1,120}$/;
const IMAGE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:jpg|jpeg|png|webp|gif)$/i;
const PRESERVE_KEYS = [
  'titleZh', 'title_zh', 'originalTitle', 'original_title', 'translation', 'translationZh', 'translation_zh',
  'summary', 'overview', 'analysis', 'tags', 'checked', 'aiTags', 'notes', 'read', 'favorite', 'later', 'archived', 'valueScore', 'value_score',
];
function hasValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  return Array.isArray(value) ? value.length > 0 : true;
}
function urlKey(raw: unknown): string {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  try {
    const url = new URL(text); url.hash = '';
    const port = url.port && !((url.protocol === 'http:' && url.port === '80') || (url.protocol === 'https:' && url.port === '443')) ? `:${url.port}` : '';
    return `${url.protocol}//${url.hostname.toLowerCase()}${port}${url.pathname.replace(/\/+$/, '') || '/'}${url.search}`;
  } catch { return text.split('#')[0]!.replace(/\/+$/, ''); }
}
function normalizeIncoming(raw: Record<string, unknown>, fallbackIso: string): { id: string; data: Record<string, unknown> } | null {
  const nested = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data) ? raw.data as Record<string, unknown> : raw;
  const title = String(nested.title ?? raw.title ?? '').trim().slice(0, 500);
  if (!title) return null;
  const url = String(nested.url ?? raw.url ?? '').trim().slice(0, 2048);
  const source = String(nested.source ?? nested.site ?? raw.source ?? '').trim().slice(0, 200) || '资讯源';
  const rawId = String(raw.id ?? nested.id ?? '').trim();
  const id = ID_RE.test(rawId) ? rawId : `news_${createHash('sha256').update(url || `${title}|${source}`).digest('hex').slice(0, 20)}`;
  const data: Record<string, unknown> = { ...nested };
  data.id = id; data.title = title; data.source = source;
  data.category = String(nested.category ?? raw.category ?? '科技与行业').trim() || '科技与行业';
  data.url = url;
  data.publishedAt = String(nested.publishedAt ?? nested.published_at ?? raw.publishedAt ?? fallbackIso).trim() || fallbackIso;
  if (nested.summary !== undefined) data.summary = String(nested.summary).slice(0, 4000);
  if (nested.body !== undefined) data.body = String(nested.body).slice(0, 20000);
  else if (nested.content !== undefined) data.body = String(nested.content).slice(0, 20000);
  else if (nested.excerpt !== undefined) data.body = String(nested.excerpt).slice(0, 4000);
  if (data.image !== undefined) {
    const imageName = String(data.image ?? '').trim();
    if (imageName.includes('..') || !IMAGE_FILE_RE.test(imageName)) delete data.image; else data.image = imageName;
  }
  return { id, data };
}
function mergeData(existing: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (key !== 'id' && key !== 'image' && !PRESERVE_KEYS.includes(key) && hasValue(value)) merged[key] = value;
  }
  for (const key of PRESERVE_KEYS) {
    if (hasValue(existing[key])) merged[key] = existing[key];
    else if (hasValue(incoming[key])) merged[key] = incoming[key];
  }
  const oldImage = typeof existing.image === 'string' ? existing.image.trim() : '';
  const newImage = typeof incoming.image === 'string' ? incoming.image.trim() : '';
  const image = !oldImage.includes('..') && IMAGE_FILE_RE.test(oldImage) ? oldImage : !newImage.includes('..') && IMAGE_FILE_RE.test(newImage) ? newImage : '';
  if (image) merged.image = image; else delete merged.image;
  return merged;
}
export function ingestNewsBatch(db: DatabaseSync, items: readonly unknown[], options: IngestNewsBatchOptions = {}): IngestNewsBatchStats {
  const now = options.now instanceof Date ? options.now : typeof options.now === 'string' && options.now.trim() ? new Date(options.now) : new Date();
  const ts = Number.isFinite(now.getTime()) ? now.toISOString() : new Date().toISOString();
  const stats: IngestNewsBatchStats = { received: items.length, inserted: 0, updated: 0, deduped: 0, skipped: 0 };
  interface ExistingRow { id: string; data: Record<string, unknown>; }
  const byId = new Map<string, ExistingRow>(); const byUrl = new Map<string, string>();
  const rows = db.prepare('SELECT id, data_json FROM news_items').all() as Array<{ id: string; data_json: string }>;
  for (const row of rows) {
    let data: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.data_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
    } catch { data = {}; }
    byId.set(row.id, { id: row.id, data });
    const key = urlKey(data.url);
    if (key && !byUrl.has(key)) byUrl.set(key, row.id);
  }
  for (const raw of items) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { stats.skipped += 1; continue; }
    const normalized = normalizeIncoming(raw as Record<string, unknown>, ts);
    if (!normalized) { stats.skipped += 1; continue; }
    const key = urlKey(normalized.data.url);
    const idHit = byId.get(normalized.id);
    const mappedId = key ? byUrl.get(key) : undefined;
    const urlHit = mappedId ? byId.get(mappedId) : undefined;
    if (idHit && urlHit && urlHit.id !== idHit.id) { stats.skipped += 1; continue; }
    const existing = idHit ?? urlHit; const targetId = existing ? existing.id : normalized.id;
    if (existing) {
      const merged = mergeData(existing.data, normalized.data); merged.id = existing.id;
      if (JSON.stringify(merged) === JSON.stringify(existing.data)) { stats.deduped += 1; continue; }
      const oldKey = urlKey(existing.data.url); const newKey = urlKey(merged.url);
      db.prepare('UPDATE news_items SET data_json = ?, last_seen_at = ? WHERE id = ?').run(JSON.stringify(merged), ts, existing.id);
      existing.data = merged;
      if (oldKey && oldKey !== newKey && byUrl.get(oldKey) === existing.id) byUrl.delete(oldKey);
      if (newKey && !byUrl.has(newKey)) byUrl.set(newKey, existing.id);
      stats.updated += 1; continue;
    }
    db.prepare(`INSERT INTO news_items (id, data_json, ai_cache_json, first_seen_at, last_seen_at) VALUES (?, ?, '{}', ?, ?)`)
      .run(targetId, JSON.stringify(normalized.data), ts, ts);
    byId.set(targetId, { id: targetId, data: normalized.data }); if (key && !byUrl.has(key)) byUrl.set(key, targetId);
    stats.inserted += 1;
  }
  return stats;
}
export function defaultNewsCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.WB_NEWS_CACHE_DIR ?? '').trim();
  if (explicit) return resolve(explicit);
  return resolve(dirname(resolve((env.WB_DB_PATH ?? '').trim() || './data/workbench-v3.sqlite')), 'news-cache');
}
function safeRelativeImagePath(imageName: string): string[] | null {
  const raw = String(imageName ?? '').trim();
  if (!raw || raw.length > 512 || raw.includes('\\') || raw.includes('\0') || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
  const parts = raw.split('/');
  for (const part of parts) if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(part) || part.includes('..')) return null;
  return /\.(?:jpg|jpeg|png|webp|gif)$/i.test(parts[parts.length - 1]!) ? parts : null;
}
export function resolveNewsImageFile(imageName: string, options: ResolveNewsImageOptions = {}): string | null {
  const parts = safeRelativeImagePath(imageName);
  if (!parts) return null;
  const env = options.env ?? process.env;
  const cacheDir = resolve((options.cacheDir ?? '').trim() || defaultNewsCacheDir(env));
  const extText = String(options.externalNewsDir ?? env.NEWS_DIR ?? '/news').trim();
  const externalDir = extText ? resolve(extText) : '';
  const roots = [{ root: cacheDir, bases: [resolve(cacheDir, 'images'), cacheDir] },
    ...(externalDir ? [{ root: externalDir, bases: [resolve(externalDir, 'images'), externalDir] }] : [])];
  for (const { root, bases } of roots) {
    let realRoot: string;
    try { if (!existsSync(root) || !statSync(root).isDirectory()) continue; realRoot = realpathSync(root); } catch { continue; }
    for (const base of bases) {
      if (base !== root && !base.startsWith(`${root}${sep}`)) continue;
      const target = resolve(base, ...parts);
      if (!target.startsWith(`${base}${sep}`) || !existsSync(target)) continue;
      try {
        if (!statSync(target).isFile()) continue;
        const realTarget = realpathSync(target);
        if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) continue;
        return realTarget;
      } catch { continue; }
    }
  }
  return null;
}
