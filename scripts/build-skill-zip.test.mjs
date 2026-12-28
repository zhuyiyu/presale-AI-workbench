import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const script = 'scripts/build-skill-zip.mjs';
const zip = 'agent-workbench-skill-v3.zip';

const EXPECTED_ENTRIES = [
  'agent-workbench/README.md',
  'agent-workbench/SKILL.md',
  'agent-workbench/icon.png',
  'agent-workbench/plugins/wb-mcp.mjs',
  'agent-workbench/references/agent-setup.md',
  'agent-workbench/references/cli-contract.md',
  'agent-workbench/references/workflows.md',
  'agent-workbench/scripts/wb.mjs',
];

function crc32Check(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    c ^= buffer[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function parseZipEntries(zipBuf) {
  const entries = [];
  let offset = 0;
  while (offset + 30 <= zipBuf.length && zipBuf.readUInt32LE(offset) === 0x04034b50) {
    const flags = zipBuf.readUInt16LE(offset + 6);
    const method = zipBuf.readUInt16LE(offset + 8);
    const dosTime = zipBuf.readUInt16LE(offset + 10);
    const dosDate = zipBuf.readUInt16LE(offset + 12);
    const crc = zipBuf.readUInt32LE(offset + 14);
    const compSize = zipBuf.readUInt32LE(offset + 18);
    const uncompSize = zipBuf.readUInt32LE(offset + 22);
    const nameLen = zipBuf.readUInt16LE(offset + 26);
    const extraLen = zipBuf.readUInt16LE(offset + 28);
    const name = zipBuf.subarray(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(data.length, uncompSize, `size mismatch for ${name}`);
    assert.equal(crc32Check(data), crc, `CRC-32 mismatch for ${name}`);
    entries.push({ name, flags, method, dosTime, dosDate, crc, data });
    offset = dataStart + compSize;
  }
  return entries;
}

function setupWorkspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'skill-zip-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const file of [
    script,
    'scripts/lib/skill-bundle.mjs',
    'skills/agent-workbench',
    'plugins/mcp-bridge/wb-mcp.mjs',
  ]) {
    cpSync(join(root, file), join(cwd, file), { recursive: true });
  }
  const run = (actions, ...args) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: actions },
    });
  return { cwd, run };
}

test('clean CI and local builds write 8-entry ZIPs without modifying frozen release-artifacts', (t) => {
  const { cwd, run } = setupWorkspace(t);
  const release = join(cwd, 'release-artifacts');
  const target = join(release, zip);
  mkdirSync(release);

  const ciRes = run('true');
  assert.equal(ciRes.status, 0, ciRes.stderr);
  assert.equal(readFileSync(target).subarray(0, 2).toString(), 'PK');
  assert.match(ciRes.stdout, /Files:\s*8\b/);

  const sums = join(release, 'SHA256SUMS.txt');
  writeFileSync(sums, 'frozen');
  writeFileSync(target, 'original');

  const localRes = run('false');
  assert.equal(localRes.status, 0, localRes.stderr);
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.equal(readFileSync(join(cwd, 'build', zip)).subarray(0, 2).toString(), 'PK');
  assert.match(localRes.stdout, /Files:\s*8\b/);

  // Duplicate output path refused
  assert.equal(run('false').status, 1);
  assert.equal(run('true').status, 1);
  assert.equal(run('false', '--out', target).status, 1);
  assert.equal(run('false', `--out=${sums}`).status, 1);
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.equal(readFileSync(sums, 'utf8'), 'frozen');

  // Even when zip is removed, SHA256SUMS.txt keeps release-artifacts frozen
  rmSync(target);
  assert.equal(run('true').status, 1);
  assert.deepEqual(readdirSync(release), ['SHA256SUMS.txt']);

  // Sibling directory sharing the same prefix is allowed
  const siblingDir = join(cwd, 'release-artifacts-candidate');
  const siblingOut = join(siblingDir, 'new.zip');
  const siblingRes = run('false', '--out', siblingOut);
  assert.equal(siblingRes.status, 0, siblingRes.stderr);
  assert.equal(readFileSync(siblingOut).subarray(0, 2).toString(), 'PK');

  // Custom output works once, fails on repeat
  assert.equal(run('false', '--out', 'custom.zip').status, 0);
  assert.equal(run('false', '--out', 'custom.zip').status, 1);
});

test('symlink aliases, nested subdirs, colon names, and dangling links are rejected safely', (t) => {
  const { cwd, run } = setupWorkspace(t);
  const release = join(cwd, 'release-artifacts');
  mkdirSync(release);
  writeFileSync(join(release, 'SHA256SUMS.txt'), 'frozen');

  const canSymlink = (() => {
    const probe = join(cwd, '.symlink-probe');
    try {
      symlinkSync(release, probe, 'dir');
      unlinkSync(probe);
      return true;
    } catch {
      return false;
    }
  })();

  // Colon in filename on Linux inside frozen release-artifacts
  if (process.platform !== 'win32') {
    const oddRes = run('false', '--out', join(release, 'a:odd.zip'));
    assert.equal(oddRes.status, 1);
    assert.equal(existsSync(join(release, 'a:odd.zip')), false);
  }

  // Nested subdirectory inside frozen release-artifacts
  const nestedRes = run('false', '--out', join(release, 'sub', 'new.zip'));
  assert.equal(nestedRes.status, 1);
  assert.equal(existsSync(join(release, 'sub')), false);

  if (canSymlink) {
    // Symlink alias pointing to release-artifacts
    const alias = join(cwd, 'alias');
    symlinkSync(release, alias, 'dir');
    assert.equal(run('false', '--out', join(alias, 'sub', 'new.zip')).status, 1);
    assert.equal(existsSync(join(release, 'sub')), false);

    // Default build dir symlinked to release-artifacts
    const buildLink = join(cwd, 'build');
    symlinkSync(release, buildLink, 'dir');
    assert.equal(run('false').status, 1);
    assert.deepEqual(readdirSync(release), ['SHA256SUMS.txt']);

    // Dangling parent symlink must fail
    const dangling = join(cwd, 'dangling-parent');
    symlinkSync(join(cwd, 'does-not-exist'), dangling, 'dir');
    assert.equal(run('false', '--out', join(dangling, 'new.zip')).status, 1);

    // Dangling file symlink at destination must fail
    const danglingFile = join(cwd, 'dangling-file.zip');
    symlinkSync(join(cwd, 'missing-target.zip'), danglingFile);
    assert.equal(run('false', '--out', danglingFile).status, 1);
  }
});

test('concurrent writes to the same output path allow exactly one winner', async (t) => {
  const { cwd } = setupWorkspace(t);
  const out = join(cwd, 'race.zip');

  const launch = () =>
    new Promise((resolvePromise) => {
      const child = spawn(process.execPath, [script, '--out', out], {
        cwd,
        env: { ...process.env, GITHUB_ACTIONS: 'false' },
        stdio: 'ignore',
      });
      child.on('close', (code) => resolvePromise(code));
    });

  const codes = await Promise.all([launch(), launch(), launch(), launch()]);
  assert.equal(codes.filter((c) => c === 0).length, 1, `expected 1 success, got ${JSON.stringify(codes)}`);
  assert.equal(codes.filter((c) => c !== 0).length, 3, `expected 3 failures, got ${JSON.stringify(codes)}`);
  assert.equal(readFileSync(out).subarray(0, 2).toString(), 'PK');
});

test('reproducible 8-entry ZIP uses fixed DOS 1980-01-01, valid CRC, and runnable extracted wb.mjs', (t) => {
  const { cwd, run } = setupWorkspace(t);
  const out1 = join(cwd, 'run1.zip');
  const out2 = join(cwd, 'run2.zip');

  const r1 = run('false', '--out', out1);
  assert.equal(r1.status, 0, r1.stderr);
  const r2 = run('false', '--out', out2);
  assert.equal(r2.status, 0, r2.stderr);

  const buf1 = readFileSync(out1);
  const buf2 = readFileSync(out2);
  assert.equal(sha256Hex(buf1), sha256Hex(buf2), 'two builds of identical inputs must be byte-identical');
  assert.equal(r1.stdout.includes('cli == skill'), false, 'must not reference stale dual CLI hash check');

  const entries = parseZipEntries(buf1);
  assert.deepEqual(
    entries.map((e) => e.name),
    EXPECTED_ENTRIES
  );
  for (const entry of entries) {
    assert.equal(entry.flags & 0x0800, 0x0800, `${entry.name} must set UTF-8 flag`);
    assert.equal(entry.dosTime, 0x0000, `${entry.name} must use fixed DOS time 00:00:00`);
    assert.equal(entry.dosDate, 0x0021, `${entry.name} must use fixed DOS date 1980-01-01`);
  }

  // Extract into an isolated directory and execute scripts/wb.mjs --help
  const extractDir = mkdtempSync(join(tmpdir(), 'skill-zip-extract-'));
  t.after(() => rmSync(extractDir, { recursive: true, force: true }));
  for (const entry of entries) {
    const dest = join(extractDir, entry.name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.data);
  }
  const cliRes = spawnSync(
    process.execPath,
    [join(extractDir, 'agent-workbench', 'scripts', 'wb.mjs'), '--help'],
    { cwd: extractDir, encoding: 'utf8' }
  );
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.match(cliRes.stdout, /workbench|wb/i);
});

test('collectSkillFiles rejects missing required files, unexpected extra files, symlinks, and escapes', (t) => {
  const { cwd, run } = setupWorkspace(t);
  const skillDir = join(cwd, 'skills', 'agent-workbench');

  // 1. Missing required file
  const savedReadme = readFileSync(join(skillDir, 'README.md'));
  rmSync(join(skillDir, 'README.md'));
  const missingRes = run('false', '--out', join(cwd, 'missing.zip'));
  assert.notEqual(missingRes.status, 0);
  assert.match(missingRes.stderr, /README\.md/);
  writeFileSync(join(skillDir, 'README.md'), savedReadme);

  // 2. Unexpected extra / sensitive file inside skillDir
  const envFile = join(skillDir, '.env');
  writeFileSync(envFile, 'SECRET=1');
  const extraRes = run('false', '--out', join(cwd, 'extra.zip'));
  assert.notEqual(extraRes.status, 0);
  assert.match(extraRes.stderr, /\.env|unexpected|extra/i);
  rmSync(envFile);

  // 3. Symlink file inside skillDir
  const savedSkillMd = readFileSync(join(skillDir, 'SKILL.md'));
  const externalFile = join(cwd, 'outside.md');
  writeFileSync(externalFile, 'outside');
  let canSymlink = true;
  try {
    rmSync(join(skillDir, 'SKILL.md'));
    symlinkSync(externalFile, join(skillDir, 'SKILL.md'));
  } catch {
    canSymlink = false;
    writeFileSync(join(skillDir, 'SKILL.md'), savedSkillMd);
  }
  if (canSymlink) {
    const linkRes = run('false', '--out', join(cwd, 'symlink.zip'));
    assert.notEqual(linkRes.status, 0);
    assert.match(linkRes.stderr, /symlink/i);
  }
});

test('build-skill-zip rejects symlinked skills and plugins/mcp-bridge parent directories with zero output', (t) => {
  const { cwd, run } = setupWorkspace(t);
  const isolated = mkdtempSync(join(tmpdir(), 'skill-zip-alt-'));
  t.after(() => rmSync(isolated, { recursive: true, force: true }));
  cpSync(join(cwd, 'skills'), join(isolated, 'skills'), { recursive: true });
  cpSync(join(cwd, 'plugins'), join(isolated, 'plugins'), { recursive: true });
  try {
    symlinkSync(join(isolated, 'skills'), join(cwd, '.p'), 'dir');
    unlinkSync(join(cwd, '.p'));
  } catch { return; }

  const skillsDir = join(cwd, 'skills');
  cpSync(skillsDir, join(cwd, 'skills.real'), { recursive: true });
  rmSync(skillsDir, { recursive: true, force: true });
  symlinkSync(join(isolated, 'skills'), skillsDir, 'dir');
  const skillsOut = join(cwd, 'skills-parent-link.zip');
  const skillsRes = run('false', '--out', skillsOut);
  assert.notEqual(skillsRes.status, 0);
  assert.match(skillsRes.stderr, /symlink/i);
  assert.equal(existsSync(skillsOut), false);
  unlinkSync(skillsDir);
  cpSync(join(cwd, 'skills.real'), skillsDir, { recursive: true });

  const mcpBridgeDir = join(cwd, 'plugins', 'mcp-bridge');
  rmSync(mcpBridgeDir, { recursive: true, force: true });
  symlinkSync(join(isolated, 'plugins', 'mcp-bridge'), mcpBridgeDir, 'dir');
  const mcpOut = join(cwd, 'mcp-parent-link.zip');
  const mcpRes = run('false', '--out', mcpOut);
  assert.notEqual(mcpRes.status, 0);
  assert.match(mcpRes.stderr, /symlink/i);
  assert.equal(existsSync(mcpOut), false);
});
