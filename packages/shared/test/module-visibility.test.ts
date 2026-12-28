import test from 'node:test';
import assert from 'node:assert/strict';
import {
  can,
  defaultAiPolicyForRole,
  defaultModuleFlagsForRole,
  resolveModuleEnabled,
  type Actor,
} from '../src/index.js';

function makeActor(overrides: Partial<Actor> = {}): Actor {
  const role = overrides.role ?? 'member';
  return {
    userId: 'u_e716',
    username: 'e716-user',
    displayName: 'E716 User',
    role,
    status: 'active',
    moduleFlags: defaultModuleFlagsForRole(role),
    aiPolicy: defaultAiPolicyForRole(role),
    authType: 'session',
    allowDirectWrite: false,
    ...overrides,
  };
}

test('e716 selector: missing, false, loading, and unloaded settings deny module visibility', () => {
  assert.equal(resolveModuleEnabled(null, 'learning'), false);
  assert.equal(resolveModuleEnabled(undefined, 'news'), false);
  assert.equal(
    resolveModuleEnabled(
      { moduleFlags: {} } as unknown as Pick<Actor, 'moduleFlags'>,
      'learning'
    ),
    false
  );
  assert.equal(
    resolveModuleEnabled(
      { moduleFlags: { learning: undefined, news: 'true' } } as unknown as Pick<Actor, 'moduleFlags'>,
      'learning'
    ),
    false
  );
  assert.equal(
    resolveModuleEnabled(
      { moduleFlags: { learning: undefined, news: 'true' } } as unknown as Pick<Actor, 'moduleFlags'>,
      'news'
    ),
    false
  );

  const bothOn = makeActor({ role: 'super_admin' });
  assert.equal(resolveModuleEnabled(bothOn, 'learning'), true);
  assert.equal(resolveModuleEnabled(bothOn, 'news'), true);
  assert.equal(resolveModuleEnabled(bothOn, 'learning', { loading: true }), false);
  assert.equal(resolveModuleEnabled(bothOn, 'news', { loading: true }), false);
  assert.equal(resolveModuleEnabled(bothOn, 'learning', { settingsLoaded: false }), false);
  assert.equal(resolveModuleEnabled(bothOn, 'news', { settingsLoaded: false }), false);
});

test('e716 selector: learning and news stay independent and match RBAC read authorization', () => {
  const learningOnly = makeActor({
    role: 'super_admin',
    moduleFlags: { calendar: false, news: false, learning: true, apps: false },
  });
  assert.equal(resolveModuleEnabled(learningOnly, 'learning'), true);
  assert.equal(resolveModuleEnabled(learningOnly, 'news'), false);
  assert.equal(can(learningOnly, 'learning.read'), true);
  assert.equal(can(learningOnly, 'news.read'), false);
  assert.equal(can(learningOnly, 'calendar.read'), false);

  const newsOnly = makeActor({
    role: 'super_admin',
    moduleFlags: { calendar: false, news: true, learning: false, apps: false },
  });
  assert.equal(resolveModuleEnabled(newsOnly, 'learning'), false);
  assert.equal(resolveModuleEnabled(newsOnly, 'news'), true);
  assert.equal(can(newsOnly, 'learning.read'), false);
  assert.equal(can(newsOnly, 'news.read'), true);

  const allOff = makeActor({
    role: 'super_admin',
    moduleFlags: { calendar: false, news: false, learning: false, apps: false },
  });
  assert.equal(resolveModuleEnabled(allOff, 'learning'), false);
  assert.equal(resolveModuleEnabled(allOff, 'news'), false);
  assert.equal(can(allOff, 'learning.read'), false);
  assert.equal(can(allOff, 'news.read'), false);

  // Missing keys are unconfigured and default-deny authorization.
  const unconfigured = makeActor({
    role: 'super_admin',
    moduleFlags: {} as Actor['moduleFlags'],
  });
  assert.equal(can(unconfigured, 'learning.read'), false);
  assert.equal(can(unconfigured, 'news.read'), false);
  assert.equal(can(unconfigured, 'calendar.read'), false);
});

test('e716 selector: guest and inactive actors never gain module access', () => {
  const guest = makeActor({ role: 'guest' });
  assert.equal(resolveModuleEnabled(guest, 'learning'), false);
  assert.equal(resolveModuleEnabled(guest, 'news'), false);
  assert.equal(can(guest, 'learning.read'), false);
  assert.equal(can(guest, 'news.read'), false);

  const guestForced = makeActor({
    role: 'guest',
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
  });
  assert.equal(resolveModuleEnabled(guestForced, 'learning'), false);
  assert.equal(resolveModuleEnabled(guestForced, 'news'), false);
  assert.equal(can(guestForced, 'learning.read'), false);
  assert.equal(can(guestForced, 'news.read'), false);

  const disabled = makeActor({ status: 'disabled' });
  assert.equal(can(disabled, 'learning.read'), false);
  assert.equal(can(disabled, 'news.read'), false);
  const disabledForced = makeActor({
    status: 'disabled',
    moduleFlags: { calendar: true, news: true, learning: true, apps: true },
  });
  assert.equal(resolveModuleEnabled(disabledForced, 'learning'), false);
  assert.equal(resolveModuleEnabled(disabledForced, 'news'), false);
});
