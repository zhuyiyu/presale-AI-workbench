import catalog from './public/catalog.js';
export const {flows:TEMPLATES,types,stagesOf}=catalog;

// Preserve original free-form stages. Never infer a business milestone from archived status.
export function projectView(p) {
  if (!p || !p.stage || stagesOf(p).includes(p.stage)) return p;
  const text = String(p.stage);
  const progress = String(p.progress || '');
  return {...p, legacyStage: p.legacyStage || text, stage:'',
    progress:progress || text};
}
export function stateView(state) {
  state.projects = state.projects.map(projectView);
  if (state.settings?.templates) state.settings.templates = TEMPLATES;
  return state;
}
function invalidStageError(message) {
  const error = new Error(message);
  error.status = 400;
  error.code = 'invalid_stage';
  return error;
}

export function validateStages(projects) {
  if (!Array.isArray(projects)) return true;
  for (const project of projects) {
    if (!project || typeof project !== 'object' || Array.isArray(project)) continue;
    if (project.type && (typeof project.type !== 'string' || !types.includes(project.type)))
      throw invalidStageError('invalid project type');
    if (project.workflow && project.type!==project.workflow)
      throw invalidStageError('invalid stage workflow');
    if (project.stage != null && project.stage !== '' && !stagesOf(project).includes(project.stage))
      throw invalidStageError('invalid stage for this project type');
  }
  return true;
}
