/**
 * Tom Modern Swiss Industrial Design System + Braun Five-Signal Color Tokens.
 * Shared across Web Workbench, Admin Console, Calendar, and Desktop Floating Widget.
 */
export const DESIGN_TOKENS = {
  surface: {
    canvas: '#F7F7F5',
    canvasAlt: '#FAFAFA',
    card: '#FFFFFF',
    subtle: '#F4F4F5',
    border: '#E4E4E7',
    borderStrong: '#D4D4D8',
  },
  ink: {
    primary: '#18181B',
    secondary: '#52525B',
    muted: '#71717A',
    inverse: '#FFFFFF',
  },
  signal: {
    /** Braun Signal Orange — primary highlight / focus */
    orange: '#FF5A00',
    /** Engineering Cobalt Blue — work / link / active */
    blue: '#0055FF',
    /** Power Green — done / online / synced */
    green: '#16A34A',
    /** Warning Amber — waiting / offline queue / conflict */
    amber: '#D97706',
    /** Alert Red — overdue / high risk / destructive */
    red: '#DC2626',
  },
  typography: {
    sansFamily:
      "'Inter', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', system-ui, -apple-system, sans-serif",
    numericVariant: 'tabular-nums',
  },
  layout: {
    assistantDrawerBreakpointPx: 1180,
    widgetWidthPx: 360,
    widgetHeightPx: 560,
    widgetOrbSizePx: 48,
    toastOffsetWithAssistantPx: 356,
  },
} as const;

export type DesignTokens = typeof DESIGN_TOKENS;
