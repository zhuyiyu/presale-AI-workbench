#!/usr/bin/env node
/**
 * Zero-dependency reproducible skill ZIP packager for Personal Workbench V3 (Node 22+ built-ins only).
 * Packs the fixed 8-entry whitelist from skills/agent-workbench/ + plugins/mcp-bridge/wb-mcp.mjs
 * into build/ locally or release-artifacts/ on GitHub Actions (or --out <new path>).
 */

import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  SKILL_BUNDLE_PREFIX,
  buildZipArchive,
  collectSkillFiles,
  crc32,
} from './lib/skill-bundle.mjs';

export { SKILL_BUNDLE_PREFIX, buildZipArchive, collectSkillFiles, crc32 };

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(SCRIPT_DIR, '..');
const SKILL_DIR = join(ROOT, 'skills', 'agent-workbench');
const MCP_PATH = join(ROOT, 'plugins', 'mcp-bridge', 'wb-mcp.mjs');
const DEFAULT_LOCAL_OUT = join(ROOT, 'build', 'agent-workbench-skill-v3.zip');
const DEFAULT_CI_OUT = join(ROOT, 'release-artifacts', 'agent-workbench-skill-v3.zip');
const RELEASE_ARTIFACTS_DIR = join(ROOT, 'release-artifacts');
const FROZEN_MANIFEST_NAME = 'SHA256SUMS.txt';

function isGitHubActions(env = process.env) {
  return String(env.GITHUB_ACTIONS || '').toLowerCase() === 'true';
}

export function resolveDefaultOut(env = process.env) {
  return isGitHubActions(env) ? DEFAULT_CI_OUT : DEFAULT_LOCAL_OUT;
}

function isPathInsideDir(targetPath, dirPath) {
  const rel = relative(dirPath, targetPath);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function projectedDirectory(dir) {
  const suffix = [];
  while (!lstatSync(dir, { throwIfNoEntry: false })) {
    if (dirname(dir) === dir) throw new Error(`Cannot resolve output directory: ${dir}`);
    suffix.unshift(basename(dir));
    dir = dirname(dir);
  }
  // A dangling link or inaccessible ancestor must fail before recursive mkdir.
  return join(realpathSync.native(dir), ...suffix);
}

function assertWritableOutputPath(resolvedOut) {
  const releaseDir = RELEASE_ARTIFACTS_DIR;
  const parent = dirname(resolvedOut);
  const actualParent = projectedDirectory(parent);
  if (
    lstatSync(join(releaseDir, FROZEN_MANIFEST_NAME), { throwIfNoEntry: false }) &&
    (isPathInsideDir(parent, releaseDir) || isPathInsideDir(actualParent, realpathSync.native(releaseDir)))
  ) {
    throw new Error(
      `Refusing to write inside frozen release directory (${releaseDir}) because ${FROZEN_MANIFEST_NAME} exists. ` +
        'Pass --out <candidate-path> to build a separate candidate archive.'
    );
  }
  if (lstatSync(resolvedOut, { throwIfNoEntry: false })) {
    throw new Error(
      `Refusing to overwrite existing file: ${resolvedOut}. Pass --out <new-path> to write to a new location.`
    );
  }
}

function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function parseArgs(argv, env = process.env) {
  const opts = { out: resolveDefaultOut(env), help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
      continue;
    }
    if (arg === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--out 需要提供输出路径');
      opts.out = resolve(process.cwd(), value);
      i += 1;
      continue;
    }
    if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value) throw new Error('--out 需要提供输出路径');
      opts.out = resolve(process.cwd(), value);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

export function buildSkillZip({ out = resolveDefaultOut() } = {}) {
  const outPath = resolve(out);
  assertWritableOutputPath(outPath);
  const entries = collectSkillFiles({ skillDir: SKILL_DIR, mcpPath: MCP_PATH, rootDir: ROOT });
  const cliEntry = entries.find((entry) => entry.name === `${SKILL_BUNDLE_PREFIX}/scripts/wb.mjs`);
  const zipBuffer = buildZipArchive(entries);
  mkdirSync(dirname(outPath), { recursive: true });
  assertWritableOutputPath(outPath);
  writeFileSync(outPath, zipBuffer, { flag: 'wx' });
  return {
    outPath,
    fileCount: entries.length,
    sizeBytes: zipBuffer.length,
    sha256: sha256Buffer(zipBuffer),
    wbCliSha256: cliEntry ? cliEntry.sha256 : '',
    files: entries.map((entry) => entry.name),
  };
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    console.error(`ERROR: ${error?.message || String(error)}`);
    return 2;
  }
  if (opts.help) {
    console.log(
      [
        'Usage: node scripts/build-skill-zip.mjs [--out <path>]',
        '',
        'Packs the fixed 8-entry whitelist from skills/agent-workbench/ and plugins/mcp-bridge/wb-mcp.mjs',
        'into a deterministic ZIP archive (fixed DOS 1980-01-01 timestamps, UTF-8 names).',
        `Default output (local): ${DEFAULT_LOCAL_OUT}`,
        `Default output (GitHub Actions): ${DEFAULT_CI_OUT}`,
        'Refuses to write into a frozen release-artifacts/ directory (with SHA256SUMS.txt) or overwrite an existing file.',
      ].join('\n')
    );
    return 0;
  }
  try {
    const result = buildSkillZip({ out: opts.out });
    const kb = (result.sizeBytes / 1024).toFixed(1);
    console.log('Skill ZIP built successfully');
    console.log(`Path: ${result.outPath}`);
    console.log(`Files: ${result.fileCount}`);
    console.log(`Size: ${result.sizeBytes} bytes (${kb} KB)`);
    console.log(`SHA-256: ${result.sha256}`);
    console.log(`wb.mjs SHA-256: ${result.wbCliSha256}`);
    return 0;
  } catch (error) {
    console.error(`ERROR: ${error?.message || String(error)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exitCode = main();
}
