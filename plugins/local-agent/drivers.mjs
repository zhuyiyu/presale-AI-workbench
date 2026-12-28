/**
 * Single source of truth for local CLI agent driver definitions.
 * Always delivers prompts over stdin (never on the command line).
 */

export const CLI_AGENT_MODES = ['cli_claude', 'cli_codex', 'cli_opencode'];

export const CLI_DRIVER_REGISTRY = {
  cli_claude: {
    defaultBin: 'claude',
    displayName: 'Claude Code',
    driverLabel: 'local-cli-claude',
    defaultModel: 'claude-cli',
    promptTransport: 'stdin',
    buildStdinArgs: () => ['-p'],
  },
  cli_codex: {
    defaultBin: 'codex',
    displayName: 'Codex',
    driverLabel: 'local-cli-codex',
    defaultModel: 'codex-cli',
    promptTransport: 'stdin',
    buildStdinArgs: () => ['exec', '-'],
  },
  cli_opencode: {
    defaultBin: 'opencode',
    displayName: 'OpenCode CLI',
    driverLabel: 'local-cli-opencode',
    defaultModel: 'opencode-cli',
    promptTransport: 'stdin',
    buildStdinArgs: (model) => {
      const args = ['run', '--standalone', '--format', 'default'];
      const trimmed = typeof model === 'string' ? model.trim() : '';
      if (trimmed) {
        args.push('--model', trimmed);
      }
      return args;
    },
  },
};

export function isCliAgentMode(mode) {
  return mode === 'cli_claude' || mode === 'cli_codex' || mode === 'cli_opencode';
}

export function getCliDriver(mode) {
  return isCliAgentMode(mode) ? CLI_DRIVER_REGISTRY[mode] : null;
}
