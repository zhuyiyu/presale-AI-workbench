/**
 * Synthetic legacy stages fixture for isolated tests.
 */
export const types = ['售前', '交付', '运维'];

export function validateStages(projects) {
  if (!Array.isArray(projects)) return false;
  return projects.every(
    (project) =>
      Boolean(project) &&
      typeof project === 'object' &&
      typeof project.type === 'string' &&
      types.includes(project.type)
  );
}

export function normalizeStage(type, stage) {
  if (!types.includes(type)) return { type: types[0], stage: typeof stage === 'string' ? stage : '' };
  return { type, stage: typeof stage === 'string' ? stage : '' };
}
