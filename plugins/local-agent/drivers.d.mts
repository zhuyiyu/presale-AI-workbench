export type CliAgentMode = 'cli_claude' | 'cli_codex' | 'cli_opencode';

export interface CliDriverDefinition {
  defaultBin: string;
  displayName: string;
  driverLabel: string;
  defaultModel: string;
  promptTransport: 'stdin';
  buildStdinArgs: (model: string) => string[];
}

export declare const CLI_AGENT_MODES: readonly CliAgentMode[];

export declare const CLI_DRIVER_REGISTRY: Record<CliAgentMode, CliDriverDefinition>;

export declare function isCliAgentMode(mode: unknown): mode is CliAgentMode;

export declare function getCliDriver(mode: unknown): CliDriverDefinition | null;
