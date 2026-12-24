#!/usr/bin/env node
/**
 * Build release packages for presale-AI-workbench (zero external npm dependencies, Node 22+):
 *   1. presale-ai-workbench-skill-<version>.zip
 *   2. presale-ai-workbench-<version>-linux.tar.gz
 *   3. presale-ai-workbench-<version>-win-x64-portable.zip (with optional bundled node.exe)
 *   4. SHA256SUMS.txt
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function parseArgs(argv) {
  const opts = { version: 'v0.3.1', out: join(ROOT, 'dist'), winNode: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--version' && argv[i + 1]) opts.version = argv[++i];
    else if (argv[i] === '--out' && argv[i + 1]) opts.out = resolve(argv[++i]);
    else if (argv[i] === '--win-node' && argv[i + 1]) opts.winNode = resolve(argv[++i]);
  }
  return opts;
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function zipDirectory(srcDir, destZip) {
  if (existsSync(destZip)) rmSync(destZip, { force: true });
  if (process.platform === 'win32') {
    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path '${srcDir}\\*' -DestinationPath '${destZip}' -Force`,
    ], { stdio: 'inherit' });
    return;
  }
  // Use python3 zipfile (always available on Linux/macOS CI & local, zero zip CLI dependency)
  const py = `
import os, sys, zipfile
src, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dest, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    for root, dirs, files in os.walk(src):
        dirs.sort()
        files.sort()
        for f in files:
            full = os.path.join(root, f)
            arc = os.path.relpath(full, src).replace(os.sep, '/')
            zf.write(full, arc)
`;
  execFileSync('python3', ['-c', py, srcDir, destZip], { stdio: 'inherit' });
}

function tarGzDirectory(parentDir, folderName, destTarGz) {
  if (existsSync(destTarGz)) rmSync(destTarGz, { force: true });
  if (process.platform === 'win32') {
    execFileSync('tar', ['-czf', destTarGz, '-C', parentDir, folderName], { stdio: 'inherit' });
    return;
  }
  execFileSync('tar', ['-czf', destTarGz, '-C', parentDir, folderName], { stdio: 'inherit' });
}

function copyCoreApp(destRoot) {
  const appDest = join(destRoot, 'app');
  mkdirSync(appDest, { recursive: true });
  const appFiles = [
    'server.mjs', 'actions.mjs', 'v22-services.mjs', 'extra.mjs', 'learning.mjs', 'relay.mjs', 'stages.mjs',
    'documents.mjs', 'operations.mjs', 'ai-settings.mjs', 'connectors.mjs',
    'http-adapters.mjs', 'migrate.mjs', 'backup.mjs', 'sync-service.mjs',
  ];
  for (const f of appFiles) {
    cpSync(join(ROOT, 'app', f), join(appDest, f));
  }
  cpSync(join(ROOT, 'app', 'public'), join(appDest, 'public'), { recursive: true });
  mkdirSync(join(destRoot, 'plugins', 'news-reader'), { recursive: true });
  cpSync(join(ROOT, 'plugins', 'news-reader', 'news.mjs'), join(destRoot, 'plugins', 'news-reader', 'news.mjs'));
  cpSync(join(ROOT, 'plugins', 'news-reader', 'news-worker.mjs'), join(destRoot, 'plugins', 'news-reader', 'news-worker.mjs'));
  cpSync(join(ROOT,'skills'),join(destRoot,'skills'),{recursive:true});
  mkdirSync(join(destRoot,'channels'),{recursive:true});
  cpSync(join(ROOT,'channels','PROTOCOL.md'),join(destRoot,'channels','PROTOCOL.md'));
  mkdirSync(join(destRoot, 'cli'), { recursive: true });
  for (const f of ['wb.mjs', 'wb', 'wb.cmd']) {
    cpSync(join(ROOT, 'cli', f), join(destRoot, 'cli', f));
  }
  cpSync(join(ROOT,'docs'), join(destRoot,'docs'), {recursive:true});
  for (const f of ['LICENSE', 'NOTICE', 'README.md','README.en.md', '.env.example']) {
    if (existsSync(join(ROOT, f))) cpSync(join(ROOT, f), join(destRoot, f));
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(opts.version)) throw Error('Invalid release version');
  if (!opts.winNode || readFileSync(opts.winNode).toString('ascii',0,2)!=='MZ') throw Error('Supply official --win-node path and adjacent LICENSE');
  const stageRoot = join(opts.out, '.staging');
  rmSync(stageRoot, { recursive: true, force: true });
  mkdirSync(opts.out, { recursive: true });
  mkdirSync(stageRoot, { recursive: true });

  // Verify cli/wb.mjs and skills/presale-ai-workbench/scripts/wb.mjs are identical
  const cliHash = sha256File(join(ROOT, 'cli', 'wb.mjs'));
  const skillCliHash = sha256File(join(ROOT, 'skills', 'presale-ai-workbench', 'scripts', 'wb.mjs'));
  if (cliHash !== skillCliHash) {
    throw new Error('cli/wb.mjs and skills/presale-ai-workbench/scripts/wb.mjs are out of sync');
  }

  // 1. Skill ZIP (WorkBuddy & Agent Skills compatible)
  const skillStage = join(stageRoot, 'skill');
  mkdirSync(skillStage, { recursive: true });
  cpSync(join(ROOT, 'skills', 'presale-ai-workbench'), join(skillStage, 'presale-ai-workbench'), { recursive: true });
  for(const f of ['LICENSE','NOTICE']) cpSync(join(ROOT,f),join(skillStage,'presale-ai-workbench',f));
  const skillZipName = `presale-ai-workbench-skill-${opts.version}.zip`;
  const skillZipPath = join(opts.out, skillZipName);
  zipDirectory(skillStage, skillZipPath);

  // 2. Linux tar.gz
  const linuxFolder = `presale-ai-workbench-${opts.version}-linux`;
  const linuxStage = join(stageRoot, linuxFolder);
  copyCoreApp(linuxStage);
  cpSync(join(ROOT, 'deploy', 'start.sh'), join(linuxStage, 'start.sh'));
  cpSync(join(ROOT, 'deploy', 'systemd'), join(linuxStage, 'systemd'), { recursive: true });
  cpSync(skillZipPath, join(linuxStage, skillZipName));
  const linuxTarName = `${linuxFolder}.tar.gz`;
  const linuxTarPath = join(opts.out, linuxTarName);
  tarGzDirectory(stageRoot, linuxFolder, linuxTarPath);

  // 3. Windows portable ZIP
  const winFolder = `presale-ai-workbench-${opts.version}-win-x64-portable`;
  const winStage = join(stageRoot, winFolder);
  copyCoreApp(winStage);
  cpSync(join(ROOT, 'deploy', 'start.bat'), join(winStage, 'start.bat'));
  cpSync(join(ROOT, 'deploy', 'stop.bat'), join(winStage, 'stop.bat'));
  cpSync(skillZipPath, join(winStage, skillZipName));
  if (opts.winNode && existsSync(opts.winNode)) {
    mkdirSync(join(winStage, 'runtime'), { recursive: true });
    cpSync(opts.winNode, join(winStage, 'runtime', 'node.exe'));
    cpSync(join(dirname(opts.winNode),'LICENSE'),join(winStage,'runtime','LICENSE'));
  }
  writeFileSync(
    join(winStage, 'QUICKSTART.txt'),
    [
      'Presale AI Workbench — Windows Portable Quick Start',
      '===================================================',
      '1. Double-click start.bat to launch (opens http://127.0.0.1:8080/ automatically).',
      `2. Connect your AI Agent (WorkBuddy / Claude Code / Codex / OpenClaw / Hermes): import ${skillZipName} or skills/presale-ai-workbench/.`,
      '3. Generate an access token in Settings -> External Agent Access. Follow docs/getting-started.md (includes a copy-paste Agent initialization prompt).',
      '4. Double-click stop.bat or close the terminal window to stop.',
      '',
    ].join('\r\n'),
    'utf8',
  );
  const winZipName = `${winFolder}.zip`;
  const winZipPath = join(opts.out, winZipName);
  zipDirectory(stageRoot + '/' + winFolder, winZipPath);

  // 4. SHA256SUMS.txt
  const artifacts = [skillZipName, linuxTarName, winZipName];
  const sums = artifacts.map(name => `${sha256File(join(opts.out, name))}  ${name}`).join('\n') + '\n';
  writeFileSync(join(opts.out, 'SHA256SUMS.txt'), sums, 'utf8');

  rmSync(stageRoot, { recursive: true, force: true });
  console.log(JSON.stringify({ ok: true, outDir: opts.out, artifacts, bundledWinNode: Boolean(opts.winNode) }, null, 2));
}

main();
