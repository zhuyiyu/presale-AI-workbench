import { z } from 'zod';

export const BootstrapModeSchema = z.enum(['standalone', 'cloud']);
export type BootstrapMode = z.infer<typeof BootstrapModeSchema>;

export const BootstrapStateSchema = z.enum(['needs_bootstrap', 'initialized', 'ambiguous_owner', 'owner_disabled', 'owner_error']);
export type BootstrapState = z.infer<typeof BootstrapStateSchema>;

export const BootstrapModuleSwitchesInputSchema = z.object({
  calendar: z.boolean().optional(),
  news: z.boolean().optional(),
  learning: z.boolean().optional(),
  apps: z.boolean().optional(),
}).strict();
export type BootstrapModuleSwitchesInput = z.infer<typeof BootstrapModuleSwitchesInputSchema>;

export const BootstrapStatusResponseSchema = z.object({
  ok: z.literal(true),
  needsBootstrap: z.boolean(),
  state: BootstrapStateSchema,
  mode: BootstrapModeSchema,
  deployerVerificationRequired: z.boolean(),
  canAssistNonSecretSteps: z.boolean(),
  instanceId: z.string().optional(),
  recoveryHint: z.string().optional(),
});
export type BootstrapStatusResponse = z.infer<typeof BootstrapStatusResponseSchema>;

export const DeployerVerifyRequestSchema = z.object({ code: z.string().min(1), instanceId: z.string().optional() });
export type DeployerVerifyRequest = z.infer<typeof DeployerVerifyRequestSchema>;

export const DeployerVerifyResponseSchema = z.object({ ok: z.literal(true), bootstrapTicket: z.string(), instanceId: z.string(), expiresAt: z.string() });
export type DeployerVerifyResponse = z.infer<typeof DeployerVerifyResponseSchema>;

export const BootstrapAssistPreviewRequestSchema = z.object({
  username: z.string().min(1).max(64),
  displayName: z.string().max(80).optional(),
  enablePasscodeLock: z.boolean().optional(),
  moduleSwitches: BootstrapModuleSwitchesInputSchema.optional(),
  bootstrapTicket: z.string().optional(),
  instanceId: z.string().optional(),
});
export type BootstrapAssistPreviewRequest = z.infer<typeof BootstrapAssistPreviewRequestSchema>;

export const BootstrapOwnerRequestSchema = z.object({
  username: z.string().min(1).max(64),
  displayName: z.string().max(80).optional(),
  password: z.string().max(200).optional(),
  confirmPassword: z.string().max(200).optional(),
  enablePasscodeLock: z.boolean().optional(),
  moduleSwitches: BootstrapModuleSwitchesInputSchema.optional(),
  bootstrapTicket: z.string().optional(),
  instanceId: z.string().optional(),
  via: z.enum(['manual', 'assisted']).optional(),
});
export type BootstrapOwnerRequest = z.infer<typeof BootstrapOwnerRequestSchema>;
