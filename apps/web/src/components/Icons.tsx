import React from 'react';

/**
 * Crisp 24-grid stroke icons — 1:1 with the legacy V2 sidebar/brand SVGs.
 * Colour follows `currentColor`; ZERO inline styles (strict CSP style-src 'self').
 */
export interface IconProps {
  size?: number;
  className?: string;
}

interface BaseProps extends IconProps {
  children: React.ReactNode;
  round?: boolean;
}

function Svg({ size = 19, className, children, round = true }: BaseProps) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinejoin="round"
      strokeLinecap={round ? 'round' : undefined}
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** Triple-check brand logo */
export function BrandLogoIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 13l5 5L21 5M3 6l4 4 6-6M14 17l2 2 5-5" />
    </Svg>
  );
}

export function TodayIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6h18v15H3z M7 3v6M17 3v6M3 11h18 M8 16h3" />
    </Svg>
  );
}

/** Calendar — same grid language as 今日聚焦, with a second row of day cells */
export function CalendarIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 6h18v15H3z M7 3v4M17 3v4M3 10h18 M8 14h2M14 14h2M8 18h2M14 18h2" />
    </Svg>
  );
}

export function LearningIcon(props: IconProps) {
  return (
    <Svg {...props} round={false}>
      <path d="M12 6Q7 3 2 5V19Q7 17 12 20Q17 17 22 19V5Q17 3 12 6V20" />
    </Svg>
  );
}

export function TasksIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h10 M8 11l4 4L21 5" />
    </Svg>
  );
}

export function ProjectsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 7V5h7l2 3h9v12H3z" />
    </Svg>
  );
}

export function BoardIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 4h18v16H3z M9 4v16M15 4v16" />
    </Svg>
  );
}

export function NotesIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 4h10M4 4v17h16V11 M10 12l9-9 2 2-9 9-3 1z" />
    </Svg>
  );
}

export function ReviewIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M3 19V5M3 19h18M7 14l4-5 4 3 6-7" />
    </Svg>
  );
}

export function AppsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z" />
    </Svg>
  );
}

export function NewsIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M4 5h16v14H4z M8 9h8M8 13h8M8 17h5" />
    </Svg>
  );
}

export function SettingsIcon({ size = 18, ...rest }: IconProps) {
  return (
    <Svg size={size} {...rest}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </Svg>
  );
}

/** Admin shield (enterprise branch only) */
export function AdminIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6z M9 12l2.2 2.2L15.5 10" />
    </Svg>
  );
}

export function LogoutIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M10 4H4v16h6M10 12h11M17 8l4 4-4 4" />
    </Svg>
  );
}

export function MicIcon({ size = 16, ...rest }: IconProps) {
  return (
    <Svg size={size} {...rest}>
      <rect x="9" y="3" width="6" height="11" rx="3" />
      <path d="M5 11a7 7 0 0 0 14 0M12 18v3M8 21h8" />
    </Svg>
  );
}

export function ZapIcon({ size = 16, ...rest }: IconProps) {
  return (
    <Svg size={size} {...rest}>
      <path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps) {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

/** Monochrome 6-dot drag grip handle (calendar items, pool cards, kanban cards) */
export function GripIcon({ size = 12, className }: IconProps) {
  return (
    <svg
      viewBox="0 0 12 12"
      width={size}
      height={size}
      fill="currentColor"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="4" cy="2.5" r="1" />
      <circle cx="8" cy="2.5" r="1" />
      <circle cx="4" cy="6" r="1" />
      <circle cx="8" cy="6" r="1" />
      <circle cx="4" cy="9.5" r="1" />
      <circle cx="8" cy="9.5" r="1" />
    </svg>
  );
}

/** Monochrome thumbtack / pin (desktop widget toolbar) */
export function PinIcon({ size = 14, className }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5.5 2.4h5" />
      <path d="M6.6 2.4v3.9l-2 3.2h6.8l-2-3.2V2.4" />
      <path d="M8 9.5V13.8" />
    </svg>
  );
}
