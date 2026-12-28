import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { normalizeNewsItem, parseNewsSourcePayload, safeHttpUrl, type NewsItem, type NewsParseMeta } from './news-source-formats.js';

// Cross-platform built-in news collection with per-source cache and safe image cache.
export interface NewsSourceConfig { name: string; url: string; category?: string; channel?: string; format?: string; intervalMinutes?: number; enabled?: boolean; limit?: number; }
export interface NewsFetchResponse { ok?: boolean; status?: number; text(): Promise<string>; arrayBuffer?(): Promise<ArrayBuffer>; headers?: { get?(name: string): string | null }; }
export type NewsFetchFn = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<NewsFetchResponse>;
export interface CollectBuiltinNewsOptions { cacheDir: string; fetchFn?: NewsFetchFn; timeoutMs?: number; sources?: NewsSourceConfig[]; downloadImages?: boolean; now?: Date; maxImageBytes?: number; maxImages?: number; }
export interface NewsSourceResult { name: string; ok: boolean; error?: string; items: NewsItem[]; fromCache: boolean; updatedAt: string; }
export interface CollectBuiltinNewsResult { items: NewsItem[]; sources: NewsSourceResult[]; errors: string[]; updatedAt: string; }
const A = '科技与职业'; const D = '兴趣与生活'; const C = '全球与社会'; const B = '财经与商业';
export const DEFAULT_NEWS_SOURCES: NewsSourceConfig[] = [
  { name: 'IT之家', category: A, intervalMinutes: 30, url: 'https://www.ithome.com/rss/' },
  { name: '量子位', category: A, intervalMinutes: 60, url: 'https://www.qbitai.com/feed' },
  { name: 'Cloudflare', category: A, intervalMinutes: 60, url: 'https://blog.cloudflare.com/rss' },
  { name: 'OpenAI', category: A, intervalMinutes: 60, url: 'https://openai.com/news/rss.xml' },
  { name: '少数派', category: D, intervalMinutes: 240, url: 'https://sspai.com/feed' },
  { name: '爱范儿', category: D, intervalMinutes: 240, url: 'https://www.ifanr.com/feed' },
  { name: 'PetaPixel', category: D, intervalMinutes: 240, url: 'https://petapixel.com/feed/' },
  { name: 'Nomadic Matt', category: D, intervalMinutes: 240, url: 'https://www.nomadicmatt.com/travel-blog/feed/' },
  { name: 'BBC', category: C, intervalMinutes: 30, url: 'https://feeds.bbci.co.uk/news/world/rss.xml' },
  { name: 'Solidot', category: C, intervalMinutes: 30, url: 'https://www.solidot.org/index.rss' },
  { name: '36氪', category: B, intervalMinutes: 30, url: 'https://www.36kr.com/feed' },
  { name: 'Hacker News', category: A, intervalMinutes: 15, url: 'https://hnrss.org/frontpage' },
  { name: '哔哩哔哩', category: D, intervalMinutes: 15, format: 'bilibili', limit: 6, url: 'https://api.bilibili.com/x/web-interface/popular?pn=1&ps=6' },
];
const SAFE_IMAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:jpg|jpeg|png|webp|gif)$/i;
const USER_AGENT = 'Mozilla/5.0 WorkReader/1.0';

export function loadNewsSourcesConfig(cacheDir: string): NewsSourceConfig[] {
  const file = join(resolve(cacheDir), 'news-sources.json');
  let parsed: unknown = null;
  try { parsed = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as unknown : null; } catch { parsed = null; }
  const custom = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' && Array.isArray((parsed as { sources?: unknown }).sources) ? (parsed as { sources: unknown[] }).sources : [];
  const disableDefaults = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (parsed as { defaults?: unknown }).defaults === false);
  const merged = new Map<string, NewsSourceConfig>();
  if (!disableDefaults) for (const source of DEFAULT_NEWS_SOURCES) merged.set(source.name, { ...source });
  for (const raw of custom) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String((raw as { name?: unknown }).name ?? '').trim(); if (!name) continue;
    const prev = merged.get(name); const rawObj = raw as Partial<NewsSourceConfig>;
    const next: NewsSourceConfig = { ...(prev ?? { name, url: '' }), ...rawObj, name, url: String(rawObj.url ?? prev?.url ?? '').trim() };
    if (rawObj.enabled === false) merged.delete(name); else merged.set(name, next);
  }
  return [...merged.values()].filter((source) => source.enabled !== false && source.url);
}
function sourceFile(cacheDir: string, name: string): string {
  return join(cacheDir, 'sources', `${createHash('sha256').update(name).digest('hex').slice(0, 16)}.json`);
}
let tmpSeq = 0;
function atomicWrite(file: string, content: string | Buffer): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpSeq++}.tmp`;
  writeFileSync(tmp, content, { mode: 0o600 });
  renameSync(tmp, file);
}
function readSnapshot(file: string, meta: NewsParseMeta, now: Date): { updatedAt: string; items: NewsItem[] } {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { updatedAt?: unknown; items?: unknown };
    const items = Array.isArray(parsed.items)
      ? parsed.items.map((raw) => raw && typeof raw === 'object' ? normalizeNewsItem(raw as Record<string, unknown>, meta, now) : null)
          .filter((x): x is NewsItem => Boolean(x)) : [];
    return { updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '', items };
  } catch { return { updatedAt: '', items: [] }; }
}
async function withTimeout<T>(task: () => Promise<T>, timeoutMs: number, controller: AbortController): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(new Error('timeout')); }, timeoutMs); });
  try { return await Promise.race([task(), timeout]); } finally { if (timer) clearTimeout(timer); }
}
async function fetchText(fetchFn: NewsFetchFn, url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  return withTimeout(async () => {
    const res = await fetchFn(url, { signal: controller.signal, headers: { 'User-Agent': USER_AGENT } });
    if (res.ok === false || (typeof res.status === 'number' && (res.status < 200 || res.status >= 300))) throw new Error(`http${res.status ?? ''}`);
    const text = await res.text(); if (text.length > 5_500_000) throw new Error('size'); return text;
  }, timeoutMs, controller);
}
function detectImageExt(buf: Buffer, contentType: string): string {
  const png = buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  const jpg = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const gif = buf.length >= 6 && buf.subarray(0, 4).toString('ascii') === 'GIF8';
  const webp = buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP';
  if (png && contentType === 'image/png') return 'png'; if (jpg && (contentType === 'image/jpeg' || contentType === 'image/jpg')) return 'jpg';
  if (gif && contentType === 'image/gif') return 'gif'; if (webp && contentType === 'image/webp') return 'webp'; return '';
}
async function fetchImage(fetchFn: NewsFetchFn, url: string, timeoutMs: number, maxBytes: number): Promise<{ buf: Buffer; ext: string } | null> {
  const controller = new AbortController();
  try {
    return await withTimeout(async () => {
      const res = await fetchFn(url, { signal: controller.signal, headers: { 'User-Agent': USER_AGENT } });
      if (res.ok === false || (typeof res.status === 'number' && (res.status < 200 || res.status >= 300))) throw new Error(`http${res.status ?? ''}`);
      const contentType = (res.headers?.get?.('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (!contentType.startsWith('image/') || typeof res.arrayBuffer !== 'function') throw new Error('not_image');
      const buf = Buffer.from(await res.arrayBuffer()); if (!buf.length || buf.length > maxBytes) throw new Error('image_size');
      const ext = detectImageExt(buf, contentType); if (!ext) throw new Error('bad_image'); return { buf, ext };
    }, timeoutMs, controller);
  } catch { return null; }
}
function imageBase(id: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(id) && !id.includes('..') ? id : createHash('sha256').update(id).digest('hex').slice(0, 24);
}
async function cacheImages(items: NewsItem[], prevById: Map<string, NewsItem>, imagesDir: string, fetchFn: NewsFetchFn, timeoutMs: number, maxBytes: number, maxImages: number, budget: { count: number }): Promise<void> {
  for (const item of items) {
    const old = prevById.get(item.id);
    const valid = (name: unknown): string => typeof name === 'string' && SAFE_IMAGE_NAME.test(name) && !name.includes('..') && existsSync(join(imagesDir, name)) ? name : '';
    const existing = valid(item.image) || valid(old?.image); if (existing) { item.image = existing; continue; }
    if (!item.imageSource || budget.count >= maxImages) continue; budget.count += 1;
    const url = safeHttpUrl(item.imageSource); if (!url) continue;
    const downloaded = await fetchImage(fetchFn, url, timeoutMs, maxBytes); if (!downloaded) continue;
    const filename = `${imageBase(item.id)}.${downloaded.ext}`;
    try { atomicWrite(join(imagesDir, filename), downloaded.buf); item.image = filename; } catch { /* skip image */ }
  }
}
async function collectSource(
  source: NewsSourceConfig, cacheDir: string, imagesDir: string, fetchFn: NewsFetchFn, timeoutMs: number,
  downloadImages: boolean, now: Date, maxImageBytes: number, maxImages: number, budget: { count: number }
): Promise<NewsSourceResult> {
  const meta: NewsParseMeta = { source: source.name, category: source.category, channel: source.channel, limit: source.limit };
  const file = sourceFile(cacheDir, source.name);
  const prev = readSnapshot(file, meta, now);
  const prevById = new Map(prev.items.map((item) => [item.id, item]));
  let items: NewsItem[] = []; let error = ''; let ok = false;
  try {
    const text = await fetchText(fetchFn, source.url, timeoutMs);
    items = parseNewsSourcePayload(text, source.format, meta, now);
    if (!items.length) throw new Error('empty source');
    ok = true;
    if (downloadImages) await cacheImages(items, prevById, imagesDir, fetchFn, timeoutMs, maxImageBytes, maxImages, budget);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    items = prev.items;
  }
  const updatedAt = ok ? now.toISOString() : prev.updatedAt || now.toISOString();
  try { atomicWrite(file, JSON.stringify({ name: source.name, updatedAt, checkedAt: now.toISOString(), ok, error, items })); }
  catch { /* keep previous snapshot on write failure */ }
  return { name: source.name, ok, ...(error ? { error } : {}), items, fromCache: !ok && items.length > 0, updatedAt };
}
export async function collectBuiltinNews(options: CollectBuiltinNewsOptions): Promise<CollectBuiltinNewsResult> {
  const cacheDir = resolve(options.cacheDir);
  const now = options.now ?? new Date();
  const fetchFn = options.fetchFn ?? (globalThis.fetch as unknown as NewsFetchFn);
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? 8000));
  const maxImageBytes = Math.max(1, Math.floor(options.maxImageBytes ?? 3_500_000));
  const maxImages = Math.max(0, Math.floor(options.maxImages ?? 36));
  const downloadImages = options.downloadImages !== false;
  const sources = (options.sources ?? loadNewsSourcesConfig(cacheDir)).filter((source) => source.enabled !== false && source.url);
  const imagesDir = join(cacheDir, 'images');
  mkdirSync(join(cacheDir, 'sources'), { recursive: true, mode: 0o700 });
  mkdirSync(imagesDir, { recursive: true, mode: 0o700 });
  const budget = { count: 0 };
  const results = await Promise.all(sources.map((source) => collectSource(source, cacheDir, imagesDir, fetchFn, timeoutMs, downloadImages, now, maxImageBytes, maxImages, budget)));
  const seen = new Set<string>(); const items: NewsItem[] = [];
  for (const result of results) for (const item of result.items) if (!seen.has(item.id)) { seen.add(item.id); items.push(item); }
  return { items, sources: results, errors: results.filter((result) => result.error).map((result) => result.name), updatedAt: now.toISOString() };
}
