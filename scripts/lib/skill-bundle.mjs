/**
 * Single-source reproducible Skill ZIP bundle module (Node 22+ built-ins only).
 * Shared by scripts/build-skill-zip.mjs and apps/api/src/routes/agent.ts (inlined by esbuild).
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { deflateRawSync } from 'node:zlib';

export const SKILL_BUNDLE_PREFIX = 'agent-workbench';

export const SKILL_BUNDLE_MANIFEST = Object.freeze([
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/README.md`, relativePath: 'README.md', source: 'skill' }),
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/SKILL.md`, relativePath: 'SKILL.md', source: 'skill' }),
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/icon.png`, relativePath: 'icon.png', source: 'skill' }),
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/plugins/wb-mcp.mjs`, relativePath: 'plugins/wb-mcp.mjs', source: 'mcp' }),
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/references/agent-setup.md`, relativePath: 'references/agent-setup.md', source: 'skill' }),
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/references/cli-contract.md`, relativePath: 'references/cli-contract.md', source: 'skill' }),
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/references/workflows.md`, relativePath: 'references/workflows.md', source: 'skill' }),
  Object.freeze({ name: `${SKILL_BUNDLE_PREFIX}/scripts/wb.mjs`, relativePath: 'scripts/wb.mjs', source: 'skill' }),
]);

const ALLOWED_SKILL_FILES = new Set(
  SKILL_BUNDLE_MANIFEST.filter((e) => e.source === 'skill').map((e) => e.relativePath)
);
const ALLOWED_SKILL_DIRS = new Set(['references', 'scripts']);

const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x0021; // 1980-01-01 00:00:00
const UTF8_FLAG = 0x0800;
const UNIX_FILE_ATTR = (0o100644 << 16) >>> 0;
const VERSION_MADE_BY_UNIX = (3 << 8) | 20;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function comparePosix(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function isInsideDir(targetPath, baseDir) {
  const rel = relative(baseDir, targetPath);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function validateArchiveName(rawName) {
  const name = String(rawName).replace(/\\/g, '/');
  if (!name || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    throw new Error(`Invalid archive entry path: ${rawName}`);
  }
  const parts = name.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Invalid archive entry path segment: ${rawName}`);
  }
  return name;
}

function assertNoSymlinkSegments(targetPath, rootDir, label) {
  const rel = relative(rootDir, targetPath);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Path escapes trusted root (${label}): ${targetPath}`);
  }
  if (!rel) return;
  let cursor = rootDir;
  for (const segment of rel.split(sep)) {
    if (!segment || segment === '.') continue;
    cursor = join(cursor, segment);
    const stat = lstatSync(cursor, { throwIfNoEntry: false });
    if (!stat) {
      throw new Error(`Missing required skill bundle path (${label}): ${cursor}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in skill bundle (${label}): ${cursor}`);
    }
  }
}

function assertNotSymlinkAndRead(filePath, label, rootRealPath = null) {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat) {
    throw new Error(`Missing required skill bundle file (${label}): ${filePath}`);
  }
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing symlink in skill bundle (${label}): ${filePath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Expected regular file in skill bundle (${label}): ${filePath}`);
  }
  const realFile = realpathSync.native(filePath);
  if (rootRealPath && !isInsideDir(realFile, rootRealPath)) {
    throw new Error(`Path escapes skill directory (${label}): ${filePath}`);
  }
  return readFileSync(realFile);
}

function scanSkillDirStrict(dirPath, skillRoot, seenLower) {
  const entries = readdirSync(dirPath, { withFileTypes: false }).sort(comparePosix);
  for (const name of entries) {
    const fullPath = join(dirPath, name);
    const stat = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stat) {
      throw new Error(`Unreadable entry in skill directory: ${fullPath}`);
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in skill bundle: ${fullPath}`);
    }
    const rel = relative(skillRoot, fullPath).split(sep).join('/');
    const lower = rel.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Case-insensitive path collision in skill bundle: ${rel}`);
    }
    seenLower.add(lower);

    if (stat.isDirectory()) {
      if (!ALLOWED_SKILL_DIRS.has(rel)) {
        throw new Error(`Unexpected extra directory in skill bundle: ${rel}`);
      }
      scanSkillDirStrict(fullPath, skillRoot, seenLower);
    } else if (stat.isFile()) {
      if (!ALLOWED_SKILL_FILES.has(rel)) {
        throw new Error(`Unexpected extra file in skill bundle: ${rel}`);
      }
    } else {
      throw new Error(`Unsupported special file in skill bundle: ${rel}`);
    }
  }
}

/**
 * Collects the exact 8 whitelisted skill bundle entries with strict symlink,
 * escape, missing-file, collision, and unexpected-file checks.
 */
export function collectSkillFiles({ skillDir, mcpPath, rootDir }) {
  if (!skillDir || typeof skillDir !== 'string') {
    throw new Error('Missing skillDir for skill bundle');
  }
  if (!mcpPath || typeof mcpPath !== 'string') {
    throw new Error('Missing mcpPath for skill bundle');
  }

  const resolvedSkillDir = resolve(skillDir);
  const resolvedMcp = resolve(mcpPath);
  let canonicalRoot = null;
  if (rootDir !== undefined) {
    if (!rootDir || typeof rootDir !== 'string') {
      throw new Error('Invalid rootDir for skill bundle');
    }
    const resolvedRoot = resolve(rootDir);
    const rootStat = lstatSync(resolvedRoot, { throwIfNoEntry: false });
    if (!rootStat) {
      throw new Error(`Missing resource root directory: ${resolvedRoot}`);
    }
    if (rootStat.isSymbolicLink()) {
      throw new Error(`Refusing symlink resource root directory: ${resolvedRoot}`);
    }
    if (!rootStat.isDirectory()) {
      throw new Error(`Resource root path is not a directory: ${resolvedRoot}`);
    }
    canonicalRoot = realpathSync.native(resolvedRoot);
    assertNoSymlinkSegments(resolvedSkillDir, resolvedRoot, 'skillDir');
    assertNoSymlinkSegments(resolvedMcp, resolvedRoot, 'plugins/wb-mcp.mjs');
  }

  const skillDirStat = lstatSync(resolvedSkillDir, { throwIfNoEntry: false });
  if (!skillDirStat) {
    throw new Error(`Missing skill directory: ${resolvedSkillDir}`);
  }
  if (skillDirStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink skill directory: ${resolvedSkillDir}`);
  }
  if (!skillDirStat.isDirectory()) {
    throw new Error(`Skill path is not a directory: ${resolvedSkillDir}`);
  }
  const skillRoot = realpathSync.native(resolvedSkillDir);
  if (canonicalRoot && !isInsideDir(skillRoot, canonicalRoot)) {
    throw new Error(`Skill directory escapes resource root: ${resolvedSkillDir}`);
  }

  scanSkillDirStrict(skillRoot, skillRoot, new Set());

  const seenNames = new Set();
  const seenLower = new Set();
  const collected = [];

  for (const item of SKILL_BUNDLE_MANIFEST) {
    const archiveName = validateArchiveName(item.name);
    const lowerName = archiveName.toLowerCase();
    if (seenNames.has(archiveName) || seenLower.has(lowerName)) {
      throw new Error(`Duplicate or colliding skill bundle entry: ${archiveName}`);
    }
    seenNames.add(archiveName);
    seenLower.add(lowerName);

    let data;
    if (item.source === 'skill') {
      const segments = item.relativePath.split('/');
      let cursor = skillRoot;
      for (let i = 0; i < segments.length - 1; i += 1) {
        cursor = join(cursor, segments[i]);
        const segStat = lstatSync(cursor, { throwIfNoEntry: false });
        if (!segStat) {
          throw new Error(`Missing required skill bundle directory: ${segments.slice(0, i + 1).join('/')}`);
        }
        if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
          throw new Error(`Refusing non-directory or symlink in skill bundle: ${cursor}`);
        }
      }
      const targetPath = join(skillRoot, ...segments);
      data = assertNotSymlinkAndRead(targetPath, item.relativePath, skillRoot);
    } else {
      data = assertNotSymlinkAndRead(resolvedMcp, item.relativePath, canonicalRoot);
    }

    collected.push({
      name: archiveName,
      relativePath: item.relativePath,
      data,
      sha256: sha256Hex(data),
      size: data.length,
    });
  }

  collected.sort((a, b) => comparePosix(a.name, b.name));
  return collected;
}

/**
 * Builds a deterministic ZIP archive (fixed DOS 1980-01-01, UTF-8 names,
 * canonical POSIX path ordering, deflate level 9 when smaller else store).
 */
export function buildZipArchive(entries) {
  const normalized = entries.map((entry) => ({
    name: validateArchiveName(entry.name),
    data: Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data),
  }));
  normalized.sort((a, b) => comparePosix(a.name, b.name));

  const seenLower = new Set();
  for (const entry of normalized) {
    const lower = entry.name.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate or colliding ZIP entry: ${entry.name}`);
    }
    seenLower.add(lower);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of normalized) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const data = entry.data;
    const compressed = deflateRawSync(data, { level: 9 });
    const useDeflate = compressed.length < data.length;
    const method = useDeflate ? 8 : 0;
    const body = useDeflate ? compressed : data;
    const crc = crc32(data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(body.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, body);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(VERSION_MADE_BY_UNIX, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(body.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(UNIX_FILE_ATTR, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + body.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}
