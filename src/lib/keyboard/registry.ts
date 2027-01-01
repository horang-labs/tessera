export type ShortcutCategory = 'tab' | 'view' | 'panel' | 'input';

export interface ShortcutDefinition {
  /** tinykeys-style key string. e.g. '$mod+Alt+t' */
  default: string;
  category: ShortcutCategory;
  /** i18n key for the action description. */
  descKey: string;
  /** The settings input also records a modifier + mouse wheel, e.g. 'Alt+WheelUp'. */
  acceptsWheel?: true;
}

export const SHORTCUT_REGISTRY = {
  'new-tab':        { default: '$mod+Alt+t',          category: 'tab',   descKey: 'shortcut.newTab' },
  'close-tab':      { default: '$mod+Alt+w',          category: 'tab',   descKey: 'shortcut.closeTab' },
  'prev-tab':       { default: 'Control+Alt+Shift+PageUp',   category: 'tab', descKey: 'shortcut.prevTab' },
  'next-tab':       { default: 'Control+Alt+Shift+PageDown', category: 'tab', descKey: 'shortcut.nextTab' },
  'prev-tab-wheel': { default: 'Alt+WheelUp',         category: 'tab',   descKey: 'shortcut.prevTabWheel', acceptsWheel: true },
  'next-tab-wheel': { default: 'Alt+WheelDown',       category: 'tab',   descKey: 'shortcut.nextTabWheel', acceptsWheel: true },
  'toggle-sidebar': { default: '$mod+Alt+b',          category: 'view',  descKey: 'shortcut.toggleSidebar' },
  'toggle-view':    { default: '$mod+Alt+k',          category: 'view',  descKey: 'shortcut.toggleView' },
  'toggle-terminal-view': { default: '$mod+Alt+g',    category: 'view',  descKey: 'shortcut.toggleTerminalView' },
  'toggle-master':  { default: '$mod+Alt+j',          category: 'view',  descKey: 'shortcut.toggleMaster' },
  'stop-session': { default: '$mod+Alt+s', category: 'panel', descKey: 'status.stopProcess' },
  'archive-session': { default: '$mod+Alt+a', category: 'panel', descKey: 'task.contextMenu.archive' },
  'split-right':    { default: '$mod+Alt+\\',         category: 'panel', descKey: 'shortcut.splitRight' },
  'split-down':     { default: '$mod+Alt+-',          category: 'panel', descKey: 'shortcut.splitDown' },
  'toggle-terminal': { default: 'Control+`',          category: 'panel', descKey: 'shortcut.toggleTerminal' },
  'focus-panel-left':  { default: '$mod+Alt+Shift+ArrowLeft',  category: 'panel', descKey: 'shortcut.focusPanelLeft' },
  'focus-panel-right': { default: '$mod+Alt+Shift+ArrowRight', category: 'panel', descKey: 'shortcut.focusPanelRight' },
  'focus-panel-up':    { default: '$mod+Alt+Shift+ArrowUp',    category: 'panel', descKey: 'shortcut.focusPanelUp' },
  'focus-panel-down':  { default: '$mod+Alt+Shift+ArrowDown',  category: 'panel', descKey: 'shortcut.focusPanelDown' },
  'voice-input':    { default: '$mod+Alt+v',          category: 'input', descKey: 'shortcut.voiceInput' },
  'toggle-plan-mode':        { default: '$mod+Alt+p', category: 'input', descKey: 'shortcut.togglePlanMode' },
  'toggle-fast-mode':        { default: '$mod+Alt+f', category: 'input', descKey: 'shortcut.toggleFastMode' },
  'open-model-selector':     { default: '$mod+Alt+m', category: 'input', descKey: 'shortcut.openModelSelector' },
  'open-reasoning-selector': { default: '$mod+Alt+r', category: 'input', descKey: 'shortcut.openReasoningSelector' },
} as const satisfies Record<string, ShortcutDefinition>;

export type ShortcutId = keyof typeof SHORTCUT_REGISTRY;

export const SHORTCUT_IDS = Object.keys(SHORTCUT_REGISTRY) as ShortcutId[];
