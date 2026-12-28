#!/usr/bin/env node
/**
 * Thin compatibility entry point for the single-source CLI in
 * skills/agent-workbench/scripts/wb.mjs.
 */
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli } from '../skills/agent-workbench/scripts/wb.mjs';

export * from '../skills/agent-workbench/scripts/wb.mjs';

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
