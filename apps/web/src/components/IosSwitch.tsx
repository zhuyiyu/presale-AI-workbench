import React from 'react';

interface IosSwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  ariaLabel: string;
  disabled?: boolean;
  id?: string;
  /** Optional right-hand state text (V2.5 `.settings-switch` style, e.g. 已开启 / 已停用). */
  statusText?: string;
}

/**
 * Iron Rule 25: wrapper is position:relative, hidden input has inset:0 + pointer-events:none
 * so toggling NEVER causes the page to jump/scroll to top.
 *
 * When `statusText` is supplied the V2.5 `.settings-switch` markup is used so every
 * toggle shows its exact right-hand state text. Without it the compact `.ios-switch`
 * markup is preserved for other callers (Admin / Projects / Apps views).
 */
export function IosSwitch({
  checked,
  onChange,
  ariaLabel,
  disabled = false,
  id,
  statusText,
}: IosSwitchProps) {
  if (statusText !== undefined) {
    return (
      <label className="settings-switch" aria-label={ariaLabel}>
        <input
          id={id}
          type="checkbox"
          role="switch"
          aria-checked={checked}
          aria-label={ariaLabel}
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span className="settings-switch-track" aria-hidden="true" />
        <span className="small settings-switch-text">{statusText}</span>
      </label>
    );
  }

  return (
    <label className="ios-switch" aria-label={ariaLabel}>
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-checked={checked}
        className="ios-switch-input"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="ios-switch-track" aria-hidden="true" />
    </label>
  );
}
