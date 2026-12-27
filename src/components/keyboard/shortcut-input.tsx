'use client';

import { useEffect, useState } from 'react';
import { formatShortcut, detectPlatform, type Platform } from '@/lib/keyboard/format';
import { hasWheelModifier, wheelKeyOf } from '@/lib/keyboard/wheel-shortcuts';
import { useI18n } from '@/lib/i18n';
import {
  settingsTelemetryClickAttributes,
  type SettingsTelemetryControl,
} from '@/lib/telemetry/ui-click';

export interface ShortcutInputProps {
  /** Current key string (tinykeys format) or empty for disabled. */
  value: string;
  /** Called with new key string. Empty string = clear/disable. Not called on cancel. */
  onChange: (value: string) => void;
  /** Override platform detection (tests). */
  platform?: Platform;
  className?: string;
  /** Also record a modifier + mouse wheel. */
  acceptsWheel?: boolean;
  telemetryControl?: SettingsTelemetryControl;
}

const MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'OS']);

function modifierParts(e: KeyboardEvent | WheelEvent): string[] {
  const parts: string[] = [];
  if (e.metaKey || e.ctrlKey) parts.push('$mod');
  if (e.altKey)               parts.push('Alt');
  if (e.shiftKey)             parts.push('Shift');
  return parts;
}

function eventToShortcut(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;

  const parts = modifierParts(e);
  let main = e.key;
  if (main.length === 1) main = main.toLowerCase();
  parts.push(main);

  return parts.join('+');
}

export function ShortcutInput({
  value,
  onChange,
  platform,
  className,
  acceptsWheel = false,
  telemetryControl,
}: ShortcutInputProps) {
  const { t } = useI18n();
  const [editing, setEditing] = useState(false);
  const plat = platform ?? detectPlatform();

  useEffect(() => {
    if (!editing) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setEditing(false);
        return;
      }
      if (e.key === 'Backspace') {
        onChange('');
        setEditing(false);
        return;
      }
      const shortcut = eventToShortcut(e);
      if (!shortcut) return;
      onChange(shortcut);
      setEditing(false);
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    const onWheel = (e: WheelEvent) => {
      const wheelKey = wheelKeyOf(e);
      // A bare wheel keeps scrolling the settings page.
      if (!wheelKey || !hasWheelModifier(e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onChange([...modifierParts(e), wheelKey].join('+'));
      setEditing(false);
    };
    if (acceptsWheel) window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('wheel', onWheel, { capture: true });
    };
  }, [acceptsWheel, editing, onChange]);

  const display = editing
    ? t(acceptsWheel ? 'settings.shortcutInput.pressKeyOrWheel' : 'settings.shortcutInput.pressKey')
    : (value ? formatShortcut(value, plat) : '—');

  return (
    <button
      {...(telemetryControl ? settingsTelemetryClickAttributes(telemetryControl) : {})}
      type="button"
      onClick={() => setEditing(true)}
      className={`px-2 py-1 text-xs font-mono rounded border ${
        editing
          ? 'border-(--accent) bg-(--input-bg) text-(--accent)'
          : 'border-(--input-border) bg-(--input-bg) text-(--text-secondary)'
      } ${className ?? ''}`}
    >
      {display}
    </button>
  );
}
