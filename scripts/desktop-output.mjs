import { lstatSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function freshTarget(temp, edition) {
  if (!temp || !['cloud', 'standalone'].includes(edition)) throw new Error('Missing runner temp or invalid edition');
  return mkdtempSync(join(resolve(temp), `wb-${edition}-`));
}

export function selectSetup(target, edition, configDir) {
  if (!target) throw new Error('Missing CARGO_TARGET_DIR');
  if (!['cloud', 'standalone'].includes(edition)) throw new Error('Invalid edition');
  const read = name => JSON.parse(readFileSync(join(configDir, name), 'utf8'));
  const cloud = read('tauri.conf.json');
  const standalone = { ...cloud, ...read('tauri.standalone.conf.json') };
  if (cloud.productName === standalone.productName || cloud.identifier === standalone.identifier) {
    throw new Error('Ambiguous desktop editions');
  }
  const { productName, version } = edition === 'cloud' ? cloud : standalone;
  if (!productName || !version) throw new Error('Missing product or version');
  const expected = `${productName}_${version}_x64-setup.exe`;
  let dir = target;
  for (const part of ['', 'release', 'bundle', 'nsis']) {
    dir = join(dir, part);
    if (!lstatSync(dir).isDirectory()) throw new Error(`Invalid build directory: ${dir}`);
  }
  const files = readdirSync(dir).filter(name => /-setup\.exe$/i.test(name));
  if (files.length !== 1 || files[0] !== expected) {
    throw new Error(`Expected only ${expected}, found ${JSON.stringify(files)}`);
  }
  const path = join(dir, expected);
  const info = lstatSync(path);
  if (!info.isFile() || !info.size || info.nlink !== 1) throw new Error(`Invalid installer: ${path}`);
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [, , action, edition] = process.argv;
  if (action === 'prepare') console.log(freshTarget(process.env.RUNNER_TEMP, edition));
  else if (action === 'select') console.log(selectSetup(process.env.CARGO_TARGET_DIR, edition, 'src-tauri'));
  else throw new Error('Expected prepare or select');
}
