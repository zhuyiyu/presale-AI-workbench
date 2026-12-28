import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { freshTarget, selectSetup } from './desktop-output.mjs';

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'desktop-out-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configDir = join(root, 'src-tauri');
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, 'tauri.conf.json'),
    JSON.stringify({
      productName: 'Personal Workbench',
      version: '3.0.0',
      identifier: 'com.workbench.personal.cloud',
    })
  );
  writeFileSync(
    join(configDir, 'tauri.standalone.conf.json'),
    JSON.stringify({
      productName: 'Personal Workbench Standalone',
      version: '3.0.0',
      identifier: 'com.workbench.personal.standalone',
    })
  );
  const runnerTemp = join(root, 'runner-temp');
  mkdirSync(runnerTemp, { recursive: true });
  return { root, configDir, runnerTemp };
}

function makeNsisDir(target) {
  const nsis = join(target, 'release', 'bundle', 'nsis');
  mkdirSync(nsis, { recursive: true });
  return nsis;
}

test('freshTarget creates unique isolated output directories', (t) => {
  const { runnerTemp } = makeFixture(t);
  const cloud1 = freshTarget(runnerTemp, 'cloud');
  const cloud2 = freshTarget(runnerTemp, 'cloud');
  const standalone = freshTarget(runnerTemp, 'standalone');
  assert.notEqual(cloud1, cloud2);
  assert.notEqual(cloud1, standalone);
  assert.throws(() => freshTarget('', 'cloud'));
  assert.throws(() => freshTarget(runnerTemp, 'invalid'));
});

test('selectSetup accepts only the exact matching installer and rejects noise, old versions, ambiguity, missing, and links', (t) => {
  const { configDir, runnerTemp } = makeFixture(t);
  const cloudTarget = freshTarget(runnerTemp, 'cloud');
  const cloudNsis = makeNsisDir(cloudTarget);
  const expectedCloud = join(cloudNsis, 'Personal Workbench_3.0.0_x64-setup.exe');

  // Missing installer
  assert.throws(() => selectSetup(cloudTarget, 'cloud', configDir), /Expected only/);

  // Exact match succeeds
  writeFileSync(expectedCloud, 'cloud-installer');
  assert.equal(selectSetup(cloudTarget, 'cloud', configDir), expectedCloud);

  // Newer unrelated-setup.exe causes failure
  const unrelated = join(cloudNsis, 'unrelated-setup.exe');
  writeFileSync(unrelated, 'other');
  const future = new Date(Date.now() + 86_400_000);
  utimesSync(unrelated, future, future);
  assert.throws(() => selectSetup(cloudTarget, 'cloud', configDir), /Expected only/);
  unlinkSync(unrelated);

  // Empty installer rejected
  writeFileSync(expectedCloud, '');
  assert.throws(() => selectSetup(cloudTarget, 'cloud', configDir), /Invalid installer/);
  writeFileSync(expectedCloud, 'cloud-installer');

  // Hard link rejected (nlink > 1)
  const hardlink = join(cloudNsis, 'alias.bin');
  linkSync(expectedCloud, hardlink);
  assert.throws(() => selectSetup(cloudTarget, 'cloud', configDir), /Invalid installer/);
  unlinkSync(hardlink);

  // Standalone checks: reject old version, reject cloud name, reject ambiguity
  const standaloneTarget = freshTarget(runnerTemp, 'standalone');
  const standaloneNsis = makeNsisDir(standaloneTarget);
  const oldStandalone = join(standaloneNsis, 'Personal Workbench Standalone_2.0.0_x64-setup.exe');
  writeFileSync(oldStandalone, 'old');
  assert.throws(() => selectSetup(standaloneTarget, 'standalone', configDir), /Expected only/);

  const expectedStandalone = join(standaloneNsis, 'Personal Workbench Standalone_3.0.0_x64-setup.exe');
  writeFileSync(expectedStandalone, 'new');
  // Both old and new present -> ambiguity error
  assert.throws(() => selectSetup(standaloneTarget, 'standalone', configDir), /Expected only/);

  unlinkSync(oldStandalone);
  assert.equal(selectSetup(standaloneTarget, 'standalone', configDir), expectedStandalone);

  // Missing CARGO_TARGET_DIR rejected
  assert.throws(() => selectSetup('', 'cloud', configDir), /Missing CARGO_TARGET_DIR/);

  // Symlinked nsis directory rejected
  const symTarget = freshTarget(runnerTemp, 'cloud');
  const symParent = join(symTarget, 'release', 'bundle');
  mkdirSync(symParent, { recursive: true });
  try {
    symlinkSync(cloudNsis, join(symParent, 'nsis'), 'dir');
    assert.throws(() => selectSetup(symTarget, 'cloud', configDir), /Invalid build directory/);
  } catch (err) {
    if (err?.code !== 'EPERM') throw err;
  }
});
