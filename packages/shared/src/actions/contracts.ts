import { z } from 'zod';
import type { Permission } from '../rbac/permissions.js';

export const ActionErrorCodeSchema = z.enum([
  'unauthorized',
  'forbidden',
  'direct_write_disabled',
  'not_found',
  'version_conflict',
  'idempotency_conflict',
  'validation_error',
  'last_super_admin_protected',
  'read_only_resource',
  'enterprise_edition_required',
  'internal_error',
]);
export type ActionErrorCode = z.infer<typeof ActionErrorCodeSchema>;

export interface ActionContractMeta {
  name: string;
  permission: Permission;
  mutating: boolean;
  requiresDirectWriteForCli: boolean;
  description: string;
}

export const ACTION_CONTRACTS: Record<string, ActionContractMeta> = {
  // Projects
  'project.create': {
    name: 'project.create',
    permission: 'project.create',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Create a project owned by the current actor',
  },
  'project.update': {
    name: 'project.update',
    permission: 'project.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update fields of an owned or shared-editor project',
  },
  'project.update_progress': {
    name: 'project.update_progress',
    permission: 'project.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update project stage, progress summary, next step, and risk',
  },
  'project.archive': {
    name: 'project.archive',
    permission: 'project.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Archive or restore a project',
  },
  'project.delete': {
    name: 'project.delete',
    permission: 'project.delete',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Delete a project with row-level optimistic locking',
  },
  'project.share_member': {
    name: 'project.share_member',
    permission: 'project.share',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Grant or revoke shared project membership',
  },

  // Tasks
  'task.create': {
    name: 'task.create',
    permission: 'task.create',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Create a task',
  },
  'task.update': {
    name: 'task.update',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update task fields with row-level optimistic locking',
  },
  'task.toggle_done': {
    name: 'task.toggle_done',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Toggle task completion state',
  },
  'task.postpone': {
    name: 'task.postpone',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Postpone task due/follow-up/scheduled date',
  },
  'task.to_waiting': {
    name: 'task.to_waiting',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Move task into waiting status with waitingFor and followUpDate',
  },
  'task.schedule_block': {
    name: 'task.schedule_block',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Schedule a task onto a calendar date/time block',
  },
  'task.set_top3': {
    name: 'task.set_top3',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Pin or unpin a task into Today TOP3 focus',
  },
  'task.record_followup': {
    name: 'task.record_followup',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Record a waiting-task follow-up, increment counter, and snooze followUpDate by workdays',
  },
  'task.delete': {
    name: 'task.delete',
    permission: 'task.delete',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Delete a task with row-level optimistic locking',
  },

  // Events
  'event.create': {
    name: 'event.create',
    permission: 'event.create',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Create a calendar event',
  },
  'event.update': {
    name: 'event.update',
    permission: 'event.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update a calendar event with row-level optimistic locking',
  },
  'event.move': {
    name: 'event.move',
    permission: 'event.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Move/reschedule a calendar event to a new date or time range',
  },
  'event.delete': {
    name: 'event.delete',
    permission: 'event.delete',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Delete a calendar event',
  },

  // Notes
  'note.create': {
    name: 'note.create',
    permission: 'note.create',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Create a quick note or project note',
  },
  'note.update': {
    name: 'note.update',
    permission: 'note.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update note content, category, or pinned status',
  },
  'note.delete': {
    name: 'note.delete',
    permission: 'note.delete',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Delete a note',
  },

  // Captures (V3.1 Quick Capture / Brain Dump)
  'capture.create': {
    name: 'capture.create',
    permission: 'capture.create',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Create a zero-friction quick capture entry',
  },
  'capture.update_status': {
    name: 'capture.update_status',
    permission: 'note.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update capture status (pending/triaged/archived) or link AI suggestion',
  },
  'capture.delete': {
    name: 'capture.delete',
    permission: 'note.delete',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Delete a quick capture entry with optimistic locking',
  },

  // Daily Shutdown (V3.1)
  'shutdown.commit': {
    name: 'shutdown.commit',
    permission: 'task.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Commit daily shutdown cleanup, progress notes, and next-day TOP3/blocks in one undoable batch',
  },

  // Documents
  'doc.save': {
    name: 'doc.save',
    permission: 'doc.save',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Save a new versioned project/review markdown document with optimistic lock',
  },

  // Inbox & Undo
  'inbox.propose': {
    name: 'inbox.propose',
    permission: 'inbox.propose',
    mutating: true,
    requiresDirectWriteForCli: false,
    description: 'Submit a pending suggestion into the user inbox',
  },
  'inbox.update': {
    name: 'inbox.update',
    permission: 'inbox.apply',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Edit a pending inbox suggestion payload or summary before confirming',
  },
  'inbox.confirm': {
    name: 'inbox.confirm',
    permission: 'inbox.apply',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Confirm and apply a pending inbox suggestion',
  },
  'inbox.ignore': {
    name: 'inbox.ignore',
    permission: 'inbox.apply',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Ignore/dismiss a pending inbox suggestion',
  },
  'inbox.undo': {
    name: 'inbox.undo',
    permission: 'inbox.undo',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Safely undo a previously applied change batch if no version drift occurred',
  },

  // Admin & User Self-Service
  'admin.user.create': {
    name: 'admin.user.create',
    permission: 'admin.users.manage',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Create a user account (admin/super_admin)',
  },
  'admin.user.update_role': {
    name: 'admin.user.update_role',
    permission: 'admin.users.manage',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Change a user system role (protects last super_admin)',
  },
  'admin.user.set_policy': {
    name: 'admin.user.set_policy',
    permission: 'admin.users.manage',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update user module flags and AI policy',
  },
  'admin.user.toggle_status': {
    name: 'admin.user.toggle_status',
    permission: 'admin.users.manage',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Enable or disable a user account (protects last super_admin)',
  },
  'admin.user.reset_password': {
    name: 'admin.user.reset_password',
    permission: 'admin.users.manage',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Reset a user account password',
  },
  'user.policy.update_self': {
    name: 'user.policy.update_self',
    permission: 'user.policy.update_self',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update current user module flags and self AI preferences',
  },
  'user.token.create': {
    name: 'user.token.create',
    permission: 'token.manage',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Issue a scoped personal API token (wba_*)',
  },
  'user.token.revoke': {
    name: 'user.token.revoke',
    permission: 'token.manage',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Revoke a personal API token',
  },
  'user.settings.update': {
    name: 'user.settings.update',
    permission: 'settings.update',
    mutating: true,
    requiresDirectWriteForCli: true,
    description: 'Update personal settings immediately (auto-save)',
  },
};

export const ActionEnvelopeSchema = z.object({
  payload: z.record(z.unknown()).optional(),
  input: z.record(z.unknown()).optional(),
  idempotencyKey: z.string().max(128).optional(),
  clientMutationId: z.string().uuid().optional(),
  expectedActorUserId: z.string().min(1).max(128).optional(),
  baseVersion: z.number().int().min(0).optional(),
  baseRevision: z.number().int().min(0).optional(),
  dryRun: z.boolean().optional(),
  via: z.enum(['web', 'widget', 'ai_confirm', 'cli', 'system']).optional(),
});
export type ActionEnvelope = z.infer<typeof ActionEnvelopeSchema>;
