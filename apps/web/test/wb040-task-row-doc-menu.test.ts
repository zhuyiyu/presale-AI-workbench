import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const readWeb = (rel: string) =>
  readFileSync(resolve(import.meta.dirname, '..', 'src', rel), 'utf8');

test('OLD-01.001: TasksView renders direct 文档 button for project-linked tasks and mounts DocumentVersionModal', () => {
  const src = readWeb('views/TasksView.tsx');
  assert.ok(src.includes("import { DocumentVersionModal } from '../components/DocumentVersionModal'"));
  assert.ok(src.includes('task-doc-btn'), 'TasksView must expose task-doc-btn in task row');
  assert.ok(src.includes('<DocumentVersionModal'), 'TasksView must open DocumentVersionModal directly');
  assert.ok(src.includes('taskId={docTask.taskId}') && src.includes('projectId={docTask.projectId}'));
});

test('TasksView folds low-frequency actions into keyboard-accessible More menu with ARIA semantics', () => {
  const src = readWeb('views/TasksView.tsx');
  assert.ok(src.includes('task-more-btn'), 'TasksView must render labeled 更多 trigger');
  assert.ok(src.includes('aria-haspopup="menu"'), 'More button must declare aria-haspopup="menu"');
  assert.ok(src.includes('aria-expanded={open}'), 'More button must expose aria-expanded');
  assert.ok(src.includes('role="menu"'), 'More popup must use role="menu"');
  assert.ok(src.includes('role="menuitem"'), 'More actions must use role="menuitem"');
  assert.ok(src.includes("e.key === 'ArrowDown'") && src.includes("e.key === 'ArrowUp'"));
  assert.ok(src.includes("e.key === 'Escape'"), 'More menu must close on Escape and restore focus');
  for (const label of ['催办话术', '顺延明日', '删除任务']) {
    assert.ok(src.includes(label), `More menu must retain action: ${label}`);
  }
});

test('views-core.css keeps 36px mobile touch targets and zero hardcoded hex in task-more styles', () => {
  const css = readWeb('styles/views-core.css');
  assert.ok(css.includes('.task-more-menu'), 'views-core.css must style .task-more-menu');
  assert.ok(css.includes('.task-more-item'), 'views-core.css must style .task-more-item');
  assert.ok(css.includes('min-height: 36px;'), 'Mobile task row buttons and menu items must keep >=36px touch height');
  const start = css.indexOf('.task-more-host');
  const end = css.indexOf('@media (hover: none), (max-width: 640px)', start);
  const block = css.slice(start, end);
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(block), 'task-more CSS must use design tokens, not raw hex');
});
