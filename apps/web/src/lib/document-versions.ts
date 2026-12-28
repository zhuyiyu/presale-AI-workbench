export interface DocumentVersionHistoryItem {
  version: number;
  markdown: string;
  updated_by?: string;
  created_at?: string;
}

export interface ProjectDocumentSnapshot {
  projectId?: string;
  taskId?: string;
  version: number;
  markdown: string;
  updatedAt?: string;
  history: DocumentVersionHistoryItem[];
}

export interface SavedDocumentPayload {
  version: number;
  markdown: string;
  projectId?: string;
  taskId?: string;
  createdAt?: string;
}

export interface DocumentConflict {
  baseVersion: number;
  serverVersion: number;
  serverMarkdown: string;
  localDraft: string;
}

export interface DocumentEditorState {
  projectId: string;
  taskId: string;
  version: number;
  serverMarkdown: string;
  draft: string;
  history: DocumentVersionHistoryItem[];
  conflict: DocumentConflict | null;
  pendingOverwriteConfirm: boolean;
  preview: boolean;
  unsavedNotice: boolean;
  localReplaced: boolean;
}

export interface ConflictSaveTarget { projectId: string; taskId?: string }
export interface DocumentSavePayload { projectId: string; taskId?: string; markdown: string; baseVersion: number }

export function formatVersionLabel(version: number): string {
  return `v${version}`;
}

export function formatVersionTime(value?: string): string {
  if (!value) return '—';
  return value.replace('T', ' ').replace(/\.\d+Z$/, '').replace(/Z$/, '');
}

export function sortVersionHistoryDesc(
  history: DocumentVersionHistoryItem[]
): DocumentVersionHistoryItem[] {
  return [...history].sort((a, b) => b.version - a.version);
}

export function createDocumentEditorState(input: {
  projectId: string;
  taskId?: string;
  document: { version: number; markdown: string };
  history?: DocumentVersionHistoryItem[];
}): DocumentEditorState {
  return {
    projectId: input.projectId, taskId: input.taskId ?? '', version: input.document.version,
    serverMarkdown: input.document.markdown, draft: input.document.markdown,
    history: sortVersionHistoryDesc(input.history ?? []),
    conflict: null, pendingOverwriteConfirm: false, preview: false, unsavedNotice: false, localReplaced: false,
  };
}

export function markDraft(state: DocumentEditorState, draft: string): DocumentEditorState {
  return { ...state, draft, conflict: state.conflict ? { ...state.conflict, localDraft: draft } : null };
}

export function toggleDocumentPreview(state: DocumentEditorState): DocumentEditorState {
  return { ...state, preview: !state.preview };
}

export function loadVersionIntoDraft(state: DocumentEditorState, version: number): DocumentEditorState {
  const found = state.history.find((item) => item.version === version);
  if (!found) return state;
  return {
    ...state, draft: found.markdown,
    conflict: state.conflict ? { ...state.conflict, localDraft: found.markdown } : null,
    preview: false, unsavedNotice: true, localReplaced: false,
  };
}

export function beginDocumentConflict(
  state: DocumentEditorState,
  serverDocument: { version: number; markdown: string }
): DocumentEditorState {
  return {
    ...state,
    conflict: { baseVersion: state.version, serverVersion: serverDocument.version, serverMarkdown: serverDocument.markdown, localDraft: state.draft },
    pendingOverwriteConfirm: false, unsavedNotice: false, localReplaced: false,
  };
}

export function buildMergeBothMarkdown(conflict: DocumentConflict): string {
  return (
    `<<<<<<< 服务器版本 (v${conflict.serverVersion})\n` +
    `${conflict.serverMarkdown}\n=======\n${conflict.localDraft}\n>>>>>>> 本地修改\n`
  );
}

export function buildConflictSavePayload(
  conflict: DocumentConflict,
  target: ConflictSaveTarget,
  mode: 'merge' | 'overwrite'
): DocumentSavePayload {
  return {
    projectId: target.projectId,
    ...(target.taskId ? { taskId: target.taskId } : {}),
    markdown: mode === 'merge' ? buildMergeBothMarkdown(conflict) : conflict.localDraft,
    baseVersion: conflict.serverVersion,
  };
}

export function requestOverwriteConfirm(state: DocumentEditorState): DocumentEditorState {
  return state.conflict ? { ...state, pendingOverwriteConfirm: true } : state;
}

export function cancelOverwriteConfirm(state: DocumentEditorState): DocumentEditorState {
  return { ...state, pendingOverwriteConfirm: false };
}

export function syncDocumentHistory(
  state: DocumentEditorState,
  history: DocumentVersionHistoryItem[]
): DocumentEditorState {
  if (!history.length) return state;
  return { ...state, history: sortVersionHistoryDesc(history) };
}

export function resolveConflictByAdoptingServer(
  state: DocumentEditorState,
  history?: DocumentVersionHistoryItem[]
): DocumentEditorState {
  if (!state.conflict) return state;
  const nextHistory = history ? sortVersionHistoryDesc(history) : state.history;
  return {
    ...state, version: state.conflict.serverVersion,
    serverMarkdown: state.conflict.serverMarkdown, draft: state.conflict.serverMarkdown,
    history: nextHistory,
    conflict: null, pendingOverwriteConfirm: false, preview: false, unsavedNotice: false, localReplaced: true,
  };
}

export function applySavedDocument(
  state: DocumentEditorState,
  saved: SavedDocumentPayload,
  history?: DocumentVersionHistoryItem[],
  submittedDraft?: string
): DocumentEditorState {
  const nextHistory =
    history && history.length
      ? sortVersionHistoryDesc(history)
      : sortVersionHistoryDesc([
          { version: saved.version, markdown: saved.markdown, created_at: '' },
          ...state.history.filter((item) => item.version !== saved.version),
        ]);
  const hasNewerDraft = submittedDraft !== undefined && state.draft !== submittedDraft;
  return {
    ...state, version: saved.version, serverMarkdown: saved.markdown,
    draft: hasNewerDraft ? state.draft : saved.markdown, history: nextHistory,
    conflict: null, pendingOverwriteConfirm: false, preview: hasNewerDraft ? state.preview : false,
    unsavedNotice: hasNewerDraft, localReplaced: false,
  };
}
