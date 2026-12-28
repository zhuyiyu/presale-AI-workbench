import { createHash } from 'node:crypto';

// Pure, dependency-free news source parsers bundled into the API server.
export class NewsParseError extends Error { constructor(message: string) { super(message); this.name = 'NewsParseError'; } }
export interface NewsParseMeta { source: string; category?: string; channel?: string; limit?: number; }
export interface NewsItem { id: string; source: string; category: string; title: string; url: string; publishedAt: string; excerpt: string; body: string; image?: string; imageSource?: string; channel: string; heat: number; tags: string[]; }
export type NewsParser = (payload: string, meta: NewsParseMeta, now: Date) => NewsItem[];
const IMAGE_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:jpg|jpeg|png|webp|gif)$/i;
const ENTITY_MAP: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™',
};
export function decodeEntities(input: string): string {
  return String(input ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, code: string) => {
    if (!code.startsWith('#')) return ENTITY_MAP[code.toLowerCase()] ?? match;
    const hex = code[1]?.toLowerCase() === 'x'; const value = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!Number.isFinite(value) || value <= 0 || value > 0x10ffff) return match;
    try { return String.fromCodePoint(value); } catch { return match; }
  });
}
function cleanText(input: string, multiline = false): string {
  let text = String(input ?? '').replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|svg|iframe|noscript|form)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(script|style|svg|iframe|noscript|form)\b[^>]*>[\s\S]*$/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|tr|blockquote|section|article)>/gi, '\n').replace(/<[^>]*>/g, ' ');
  text = decodeEntities(text);
  return multiline ? text.replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim() : text.replace(/\s+/g, ' ').trim();
}
function isPrivateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const p = host.split('.').map(Number); if (p.some((n) => n > 255)) return true;
    const [a, b] = p as [number, number, number, number];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  return host.includes(':') && (host === '::' || host === '::1' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80') || host.startsWith('::ffff:127.') || host.startsWith('::ffff:10.') || host.startsWith('::ffff:192.168.'));
}
export function safeHttpUrl(raw: unknown): string {
  const value = String(raw ?? '').trim();
  if (!value || /[\u0000-\u0020\u007f\\]/.test(value)) return '';
  try {
    const u = new URL(value);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname || u.username || u.password) return '';
    if (isPrivateHost(u.hostname) || (!u.hostname.includes('.') && !u.hostname.includes(':'))) return '';
    return u.port && u.port !== '80' && u.port !== '443' ? '' : u.toString();
  } catch { return ''; }
}
function xmlValue(fragment: string): string {
  const raw = String(fragment ?? ''); if (!raw) return '';
  return raw.includes('<![CDATA[') ? raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_m, c: string) => c).trim() : decodeEntities(raw.replace(/<[^>]+>/g, '')).trim();
}
function extractTag(block: string, names: string[]): string {
  for (const name of names) {
    const m = block.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
    if (m && m[1] !== undefined) return m[1];
  }
  return '';
}
function extractAttr(tag: string, name: string): string {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i'));
  return m ? decodeEntities(m[1] ?? m[2] ?? m[3] ?? '') : '';
}
function assertBalancedXml(xml: string): void {
  const text = String(xml ?? ''); if (!text.trim()) throw new NewsParseError('empty feed');
  const stripped = text.replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const stack: string[] = []; let count = 0;
  for (const m of stripped.matchAll(/<\s*(\/?)\s*([A-Za-z_][\w:.-]*)([^>]*)>/g)) {
    const name = (m[2] ?? '').toLowerCase(); if (!name) continue; count += 1;
    if (m[1] === '/') { if (stack.pop() !== name) throw new NewsParseError('malformed xml'); }
    else if (!/\/\s*$/.test(m[3] ?? '')) stack.push(name);
  }
  if (count === 0 || stack.length > 0) throw new NewsParseError('malformed xml');
}
function firstImageCandidate(block: string, html: string): string {
  for (const tag of block.match(/<(?:media:content|media:thumbnail|enclosure|link)\b[^>]*>/gi) ?? []) {
    const local = (tag.match(/^<\s*([A-Za-z_][\w:.-]*)/)?.[1] ?? '').toLowerCase();
    const url = extractAttr(tag, 'url') || extractAttr(tag, 'href'); if (!url) continue;
    const type = extractAttr(tag, 'type').toLowerCase(); const rel = extractAttr(tag, 'rel').toLowerCase();
    const imageType = type.startsWith('image/'); const imageExt = /\.(?:png|jpe?g|webp|gif)(?:[?#]|$)/i.test(url);
    const ok = local.endsWith('thumbnail') || (local === 'link' ? rel === 'enclosure' && (imageType || imageExt) : imageType || (!type && imageExt));
    if (ok) { const safe = safeHttpUrl(url); if (safe) return safe; }
  }
  for (const m of html.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    const safe = safeHttpUrl(decodeEntities(m[1] ?? m[2] ?? m[3] ?? '')); if (safe) return safe;
  }
  return '';
}
function parseDate(raw: string, now: Date): string {
  const ms = Date.parse(String(raw ?? '').trim());
  return Number.isFinite(ms) ? new Date(Math.min(ms, now.getTime())).toISOString() : now.toISOString();
}
export function normalizeNewsItem(raw: Record<string, unknown>, meta: NewsParseMeta, now = new Date()): NewsItem | null {
  const title = cleanText(String(raw.title ?? '')).slice(0, 240); const url = safeHttpUrl(raw.url);
  if (!title || !url) return null;
  const rawId = String(raw.id ?? '').trim();
  const id = /^[A-Za-z0-9._:-]{1,120}$/.test(rawId) ? rawId : createHash('sha256').update(url.split('#')[0] ?? url).digest('hex').slice(0, 24);
  const excerpt = cleanText(String(raw.excerpt ?? raw.summary ?? '')).slice(0, 270);
  const body = cleanText(String(raw.body ?? raw.content ?? excerpt), true).slice(0, 32000) || excerpt;
  const imageSource = safeHttpUrl(raw.imageSource); const imageRaw = String(raw.image ?? '').trim();
  const image = !imageRaw.includes('..') && IMAGE_FILE_RE.test(imageRaw) ? imageRaw : '';
  const tags = Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).map((t) => t.trim()).slice(0, 12) : [];
  const heatNum = Number(raw.heat ?? 0);
  return {
    id, source: String(raw.source ?? meta.source ?? '资讯源').trim().slice(0, 200) || '资讯源', category: String(raw.category ?? meta.category ?? '科技与行业').trim() || '科技与行业',
    title, url, publishedAt: parseDate(String(raw.publishedAt ?? raw.published ?? ''), now), excerpt, body, ...(imageSource ? { imageSource } : {}), ...(image ? { image } : {}),
    channel: String(raw.channel ?? meta.channel ?? 'RSS'), heat: Number.isFinite(heatNum) ? Math.max(0, Math.min(100, Math.floor(heatNum))) : 0, tags,
  };
}
export function parseRssFeed(xml: string, meta: NewsParseMeta, now = new Date()): NewsItem[] {
  assertBalancedXml(xml); if (!/<(?:rss|channel)\b/i.test(xml)) throw new NewsParseError('not rss');
  const blocks = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map((m) => m[1] ?? '').slice(0, meta.limit ?? 8);
  if (!blocks.length) throw new NewsParseError('empty feed');
  const out: NewsItem[] = [];
  for (const block of blocks) {
    const description = xmlValue(extractTag(block, ['description', 'summary'])); const content = xmlValue(extractTag(block, ['content:encoded', 'content']));
    const item = normalizeNewsItem({
      title: xmlValue(extractTag(block, ['title'])), url: xmlValue(extractTag(block, ['link'])) || xmlValue(extractTag(block, ['guid'])),
      publishedAt: xmlValue(extractTag(block, ['pubDate', 'published', 'updated', 'dc:date'])), excerpt: description || content, body: content || description,
      imageSource: firstImageCandidate(block, content || description), channel: meta.channel ?? 'RSS',
    }, meta, now);
    if (item) out.push(item);
  }
  if (!out.length) throw new NewsParseError('no valid items');
  return out;
}
export function parseAtomFeed(xml: string, meta: NewsParseMeta, now = new Date()): NewsItem[] {
  assertBalancedXml(xml); if (!/<(?:feed|entry)\b/i.test(xml)) throw new NewsParseError('not atom');
  const blocks = [...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)].map((m) => m[1] ?? '').slice(0, meta.limit ?? 8);
  if (!blocks.length) throw new NewsParseError('empty feed');
  const out: NewsItem[] = [];
  for (const block of blocks) {
    let alternate = ''; let other = '';
    for (const tag of block.match(/<link\b[^>]*>/gi) ?? []) {
      const rel = extractAttr(tag, 'rel').toLowerCase(); const href = extractAttr(tag, 'href'); if (!href) continue;
      if (!rel || rel === 'alternate') { alternate = href; if (rel === 'alternate') break; }
      else if (!other && rel !== 'enclosure' && rel !== 'self') other = href;
    }
    const summary = xmlValue(extractTag(block, ['summary'])); const content = xmlValue(extractTag(block, ['content']));
    const item = normalizeNewsItem({
      title: xmlValue(extractTag(block, ['title'])), url: alternate || other, publishedAt: xmlValue(extractTag(block, ['published', 'updated', 'issued'])),
      excerpt: summary || content, body: content || summary, imageSource: firstImageCandidate(block, content || summary), channel: meta.channel ?? 'Atom',
    }, meta, now);
    if (item) out.push(item);
  }
  if (!out.length) throw new NewsParseError('no valid items');
  return out;
}
function parseJson(payload: string): unknown {
  try { return JSON.parse(payload) as unknown; } catch { throw new NewsParseError('invalid json'); }
}
export function parseBilibiliJson(payload: string, meta: NewsParseMeta, now = new Date()): NewsItem[] {
  const parsed = parseJson(payload) as { data?: { list?: unknown } } | null; const list = parsed?.data?.list;
  if (!Array.isArray(list)) throw new NewsParseError('missing data.list');
  const out: NewsItem[] = [];
  list.slice(0, meta.limit ?? 6).forEach((raw, index) => {
    if (!raw || typeof raw !== 'object') return;
    const v = raw as Record<string, unknown>; const bvid = String(v.bvid ?? '').trim(); if (!bvid) return;
    const pubdate = Number(v.pubdate);
    const item = normalizeNewsItem({
      title: String(v.title ?? ''), url: `https://www.bilibili.com/video/${encodeURIComponent(bvid)}`,
      publishedAt: Number.isFinite(pubdate) && pubdate > 0 ? new Date(pubdate * 1000).toISOString() : '',
      excerpt: String(v.desc ?? ''), body: String(v.desc ?? ''), imageSource: String(v.pic ?? ''), channel: '热榜', heat: Math.max(0, 100 - index * 8),
    }, meta, now);
    if (item) out.push(item);
  });
  if (!out.length) throw new NewsParseError('no valid items');
  return out;
}
export function parseSearchJson(payload: string, meta: NewsParseMeta, now = new Date()): NewsItem[] {
  const parsed = parseJson(payload) as { results?: unknown } | null;
  if (!Array.isArray(parsed?.results)) throw new NewsParseError('missing results');
  const out: NewsItem[] = [];
  for (const raw of parsed.results.slice(0, meta.limit ?? 4)) {
    if (!raw || typeof raw !== 'object') continue;
    const v = raw as Record<string, unknown>; const url = safeHttpUrl(v.url); if (!url) continue;
    let source = meta.source || '搜索'; try { source = new URL(url).hostname || source; } catch { /* keep configured source */ }
    const item = normalizeNewsItem({
      title: String(v.title ?? ''), url, source, publishedAt: String(v.publishedDate ?? v.pubdate ?? v.publishedAt ?? ''),
      excerpt: String(v.content ?? v.excerpt ?? ''), body: String(v.content ?? v.body ?? ''), imageSource: String(v.image ?? v.imageUrl ?? ''), channel: '搜索',
    }, meta, now);
    if (item) out.push(item);
  }
  if (!out.length) throw new NewsParseError('no valid items');
  return out;
}
export function parseHtmlList(payload: string, meta: NewsParseMeta, now = new Date()): NewsItem[] {
  const out: NewsItem[] = []; const re = /<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi;
  for (const m of String(payload ?? '').matchAll(re)) {
    const url = safeHttpUrl(decodeEntities(m[1] ?? m[2] ?? m[3] ?? '')); if (!url) continue;
    const item = normalizeNewsItem({ title: cleanText(decodeEntities(m[4] ?? '')), url, excerpt: '', body: '', channel: meta.channel ?? 'HTML' }, meta, now);
    if (item) out.push(item);
    if (out.length >= (meta.limit ?? 10)) break;
  }
  if (!out.length) throw new NewsParseError('no valid items');
  return out;
}
export function parseJsonFeed(payload: string, meta: NewsParseMeta, now = new Date()): NewsItem[] {
  const parsed = parseJson(payload); const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  const data = obj?.data;
  if (data && typeof data === 'object' && Array.isArray((data as Record<string, unknown>).list)) return parseBilibiliJson(payload, meta, now);
  if (obj && Array.isArray(obj.results)) return parseSearchJson(payload, meta, now);
  let list: unknown[] = Array.isArray(parsed) ? parsed : [];
  if (obj && !list.length) {
    for (const key of ['items', 'articles', 'news', 'data']) {
      const value = obj[key];
      if (Array.isArray(value)) { list = value; break; }
      if (value && typeof value === 'object' && Array.isArray((value as Record<string, unknown>).items)) { list = (value as Record<string, unknown>).items as unknown[]; break; }
    }
    if (!list.length && (typeof obj.id === 'string' || typeof obj.title === 'string')) list = [obj];
  }
  const out: NewsItem[] = [];
  for (const raw of list.slice(0, meta.limit ?? 10)) {
    if (!raw || typeof raw !== 'object') continue;
    const value = raw as Record<string, unknown>;
    const nested = value.data && typeof value.data === 'object' && !Array.isArray(value.data) ? value.data as Record<string, unknown> : value;
    const item = normalizeNewsItem({
      title: String(nested.title ?? ''), url: String(nested.url ?? nested.link ?? ''), source: String(nested.source ?? nested.site ?? meta.source ?? ''), category: String(nested.category ?? meta.category ?? ''),
      publishedAt: String(nested.publishedAt ?? nested.published_at ?? nested.date_published ?? nested.pubDate ?? ''), excerpt: String(nested.excerpt ?? nested.summary ?? nested.description ?? nested.content_text ?? ''),
      body: String(nested.body ?? nested.content ?? nested.content_html ?? nested.content_text ?? nested.summary ?? nested.excerpt ?? ''), imageSource: safeHttpUrl(nested.imageUrl ?? nested.image ?? nested.banner_image ?? ''), channel: meta.channel ?? 'JSON', tags: nested.tags, heat: nested.heat,
    }, meta, now);
    if (item) out.push(item);
  }
  if (!out.length) throw new NewsParseError('no valid items');
  return out;
}
const customParsers = new Map<string, NewsParser>();
export function registerNewsSourceParser(format: string, parser: NewsParser): void {
  const key = String(format ?? '').trim().toLowerCase(); if (!key) throw new NewsParseError('empty parser format'); customParsers.set(key, parser);
}
export function parseNewsSourcePayload(payload: string, format: string | undefined, meta: NewsParseMeta, now = new Date()): NewsItem[] {
  const text = String(payload ?? '').trim(); if (!text) throw new NewsParseError('empty response');
  const hint = String(format ?? '').trim().toLowerCase();
  if (hint) {
    const custom = customParsers.get(hint); if (custom) return custom(text, meta, now);
    if (hint === 'rss' || hint === 'rss2' || hint === 'xml') return parseRssFeed(text, meta, now);
    if (hint === 'atom') return parseAtomFeed(text, meta, now);
    if (hint === 'bilibili') return parseBilibiliJson(text, meta, now);
    if (hint === 'search') return parseSearchJson(text, meta, now);
    if (hint === 'html') return parseHtmlList(text, meta, now);
    if (hint === 'json') return parseJsonFeed(text, meta, now);
    throw new NewsParseError(`unsupported source format: ${hint}`);
  }
  if (text.startsWith('<')) {
    if (/<(?:feed|entry)\b/i.test(text) && !/<rss\b/i.test(text)) return parseAtomFeed(text, meta, now);
    if (/<rss\b|<channel\b/i.test(text)) return parseRssFeed(text, meta, now);
    return /<html\b|<a\b/i.test(text) ? parseHtmlList(text, meta, now) : parseRssFeed(text, meta, now);
  }
  if (text.startsWith('{') || text.startsWith('[')) return parseJsonFeed(text, meta, now);
  throw new NewsParseError('unsupported source format');
}
