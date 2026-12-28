#!/usr/bin/env node
/**
 * Read-only release input version consistency checker.
 * Single source of truth: <root>/package.json version.
 *
 * Usage:
 *   node scripts/check-release-inputs.mjs [--root <dir>] [--strict-release]
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let strictRelease = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--strict-release') {
      strictRelease = true;
      continue;
    }
    if (arg === '--root') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('--root requires a directory path');
      }
      root = resolve(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (!value) throw new Error('--root requires a directory path');
      root = resolve(value);
      continue;
    }
    throw new Error(`Unknown argument: ${arg}`);
  }
  return { root, strictRelease };
}

function readText(root, relPath) {
  const full = resolve(root, relPath);
  if (!existsSync(full)) {
    throw new Error(`Missing required file: ${relPath}`);
  }
  return readFileSync(full, 'utf8');
}

function readJson(root, relPath) {
  const text = readText(root, relPath);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid JSON in ${relPath}: ${error?.message || String(error)}`);
  }
}

function extractCargoPackageVersion(tomlText) {
  const pkgSectionMatch = /\[package\]([\s\S]*?)(?=\n\[[^\]]+\]|$)/.exec(tomlText);
  if (!pkgSectionMatch) return null;
  const versionMatch = /^\s*version\s*=\s*"([^"]+)"/m.exec(pkgSectionMatch[1]);
  return versionMatch ? versionMatch[1] : null;
}

function extractSkillFrontmatterVersion(mdText) {
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(mdText);
  if (!fmMatch) return null;
  const versionMatch = /^\s*version\s*:\s*["']?([^"'\r\n]+)["']?\s*$/m.exec(fmMatch[1]);
  return versionMatch ? versionMatch[1].trim() : null;
}

function extractCliVersion(cliText) {
  const constMatch = /export\s+const\s+CLI_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(cliText);
  return constMatch ? constMatch[1] : null;
}

function extractBalancedBlock(text, openBraceIndex) {
  if (openBraceIndex < 0 || text[openBraceIndex] !== '{') return null;
  let depth = 0;
  for (let i = openBraceIndex; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}' && --depth === 0) return text.slice(openBraceIndex, i + 1);
  }
  return null;
}

function extractFieldExpr(block, field) {
  if (!block) return '<route/function missing>';
  const match = new RegExp(`\\b${field}\\s*:\\s*([^,\\n}]+)`).exec(block);
  return match ? match[1].trim() : '<missing>';
}

function extractNamedBlock(text, pattern) {
  const match = pattern.exec(text);
  return match ? extractBalancedBlock(text, match.index + match[0].length - 1) : null;
}

function extractMcpServerVersion(mcpText) {
  const match = /SERVER_INFO\s*=\s*Object\.freeze\(\{[^}]*version\s*:\s*['"]([^'"]+)['"]/.exec(mcpText);
  return match ? match[1] : null;
}

function isStrictDesktopReleaseVersion(version) {
  // MSI/NSIS release installers require numeric major.minor.patch without prerelease/build tags.
  return /^\d+\.\d+\.\d+$/.test(version);
}

function main() {
  const { root, strictRelease } = parseArgs(process.argv.slice(2));
  const failures = [];
  const checked = [];

  const rootPkg = readJson(root, 'package.json');
  const expectedVersion = typeof rootPkg?.version === 'string' ? rootPkg.version.trim() : '';
  if (!expectedVersion) {
    console.error('FAIL package.json: missing or empty "version"');
    process.exit(1);
  }

  const checkEqual = (label, actual) => {
    checked.push(label);
    if (actual !== expectedVersion) {
      failures.push({
        label,
        expected: expectedVersion,
        actual: actual === undefined || actual === null ? '<missing>' : String(actual),
      });
    }
  };

  // 1. package-lock.json
  try {
    const lock = readJson(root, 'package-lock.json');
    checkEqual('package-lock.json#version', lock?.version);
    checkEqual('package-lock.json#packages[""].version', lock?.packages?.['']?.version);
    for (const wsPath of ['packages/shared', 'apps/api', 'apps/web']) {
      checkEqual(`package-lock.json#packages["${wsPath}"].version`, lock?.packages?.[wsPath]?.version);
    }
  } catch (error) {
    failures.push({ label: 'package-lock.json', expected: expectedVersion, actual: error.message });
  }

  // 2. workspace package.json files
  for (const wsPkg of ['packages/shared/package.json', 'apps/api/package.json', 'apps/web/package.json']) {
    try {
      const pkg = readJson(root, wsPkg);
      checkEqual(`${wsPkg}#version`, pkg?.version);
    } catch (error) {
      failures.push({ label: wsPkg, expected: expectedVersion, actual: error.message });
    }
  }

  // 3. Cargo.toml ([package].version)
  try {
    const cargo = readText(root, 'apps/desktop/src-tauri/Cargo.toml');
    checkEqual('apps/desktop/src-tauri/Cargo.toml#[package].version', extractCargoPackageVersion(cargo));
  } catch (error) {
    failures.push({
      label: 'apps/desktop/src-tauri/Cargo.toml',
      expected: expectedVersion,
      actual: error.message,
    });
  }

  // 4. Tauri configs
  for (const tauriConf of [
    'apps/desktop/src-tauri/tauri.conf.json',
    'apps/desktop/src-tauri/tauri.standalone.conf.json',
  ]) {
    try {
      const conf = readJson(root, tauriConf);
      checkEqual(`${tauriConf}#version`, conf?.version);
    } catch (error) {
      failures.push({ label: tauriConf, expected: expectedVersion, actual: error.message });
    }
  }

  // 5. CLI single-source version and helpText() binding
  try {
    const cliText = readText(root, 'skills/agent-workbench/scripts/wb.mjs');
    checkEqual('skills/agent-workbench/scripts/wb.mjs#CLI_VERSION', extractCliVersion(cliText));
    const helpExpr = extractFieldExpr(extractNamedBlock(cliText, /function\s+helpText\s*\([^)]*\)\s*\{/), 'version');
    checked.push('skills/agent-workbench/scripts/wb.mjs#helpText.version');
    if (helpExpr !== 'CLI_VERSION') {
      failures.push({ label: 'skills/agent-workbench/scripts/wb.mjs#helpText.version', expected: 'CLI_VERSION', actual: helpExpr });
    }
  } catch (error) {
    failures.push({
      label: 'skills/agent-workbench/scripts/wb.mjs',
      expected: expectedVersion,
      actual: error.message,
    });
  }

  // 6. MCP SERVER_INFO.version (independent from PROTOCOL_VERSION)
  try {
    const mcpText = readText(root, 'plugins/mcp-bridge/wb-mcp.mjs');
    checkEqual('plugins/mcp-bridge/wb-mcp.mjs#SERVER_INFO.version', extractMcpServerVersion(mcpText));
  } catch (error) {
    failures.push({
      label: 'plugins/mcp-bridge/wb-mcp.mjs',
      expected: expectedVersion,
      actual: error.message,
    });
  }

  // 7. SKILL.md frontmatter version
  try {
    const skillMd = readText(root, 'skills/agent-workbench/SKILL.md');
    checkEqual('skills/agent-workbench/SKILL.md#frontmatter.version', extractSkillFrontmatterVersion(skillMd));
  } catch (error) {
    failures.push({
      label: 'skills/agent-workbench/SKILL.md',
      expected: expectedVersion,
      actual: error.message,
    });
  }

  // 8. API static root package.json imports and output field bindings
  const apiChecks = [
    ['apps/api/src/app.ts', "import rootPkg from '../../../package.json' with { type: 'json' };", [['/health', [['version', 'PRODUCT_VERSION']]]]],
    ['apps/api/src/routes/agent.ts', "import rootPkg from '../../../../package.json' with { type: 'json' };", [
      ['/status', [['version', 'PRODUCT_VERSION'], ['productVersion', 'PRODUCT_VERSION']]],
      ['/schema', [['version', "'3.0.0-m1'"], ['productVersion', 'PRODUCT_VERSION']]],
      ['/skill-bundle', [['version', 'PRODUCT_VERSION'], ['productVersion', 'PRODUCT_VERSION']]],
    ]],
  ];
  for (const [apiFile, importSnippet, routes] of apiChecks) {
    try {
      const apiText = readText(root, apiFile);
      checked.push(`${apiFile}#rootPkgImport`, `${apiFile}#PRODUCT_VERSION`);
      if (!apiText.includes(importSnippet)) {
        failures.push({ label: `${apiFile}#rootPkgImport`, expected: importSnippet, actual: 'missing static root package.json import' });
      }
      if (!/(?:export\s+)?const\s+PRODUCT_VERSION(?:\s*:\s*string)?\s*=\s*rootPkg\.version\s*;/.test(apiText)) {
        failures.push({ label: `${apiFile}#PRODUCT_VERSION`, expected: 'PRODUCT_VERSION = rootPkg.version', actual: 'missing or tampered binding' });
      }
      for (const [routePath, fields] of routes) {
        const block = extractNamedBlock(apiText, new RegExp(`app\\.get\\(\\s*['"]${routePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"][\\s\\S]*?\\{`));
        for (const [field, expectedExpr] of fields) {
          const label = `${apiFile}#${routePath}.${field}`;
          const actualExpr = extractFieldExpr(block, field);
          checked.push(label);
          if (actualExpr !== expectedExpr) failures.push({ label, expected: expectedExpr, actual: actualExpr });
        }
      }
    } catch (error) {
      failures.push({ label: apiFile, expected: expectedVersion, actual: error.message });
    }
  }

  // 9. Strict release gate for desktop installer version compatibility
  if (strictRelease && !isStrictDesktopReleaseVersion(expectedVersion)) {
    failures.push({
      label: 'package.json#strict-release',
      expected: 'MAJOR.MINOR.PATCH (no prerelease suffix for MSI/NSIS release installers)',
      actual: `${expectedVersion} (prerelease blocked; do not silently rewrite version)`,
    });
  }

  if (failures.length > 0) {
    console.error(`Release input version check FAILED (source package.json=${expectedVersion}):`);
    for (const f of failures) {
      console.error(`  - ${f.label}: expected=${f.expected}, actual=${f.actual}`);
    }
    process.exit(1);
  }

  console.log(
    `Release input version check PASSED (version=${expectedVersion}, checks=${checked.length}, strictRelease=${strictRelease}).`
  );
}

main();
