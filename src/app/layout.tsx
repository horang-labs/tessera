import type { Metadata, Viewport } from 'next';
import ThemeInitializer from '@/components/theme-initializer';
import '@xterm/xterm/css/xterm.css';
import 'monaco-editor/min/vs/editor/editor.main.css';
import './globals.css';
import './terminal.css';
import { I18nHtmlLang } from '@/components/i18n-html-lang';
import { RendererConsoleBridge } from '@/components/renderer-console-bridge';
import { Agentation } from 'agentation';
import { ElectronCloseDialog } from '@/components/layout/electron-close-dialog';
import { TelemetryProvider } from '@/components/telemetry/telemetry-provider';
import {
  DEFAULT_FONT_SCALE,
  FONT_SCALE_MIGRATIONS,
  FONT_SCALE_OPTIONS,
} from '@/lib/settings/provider-defaults';

import { SessionSummaryHover } from '@/components/chat/session-summary-hover';

export const metadata: Metadata = {
  title: 'Tessera',
  description: 'Multi-provider chat development tool',
};

// `width` and `initialScale` restate Next's default; declaring `viewport` replaces it.
// `interactiveWidget` is the part that matters: the browser default, `resizes-visual`,
// lets the soft keyboard shrink only the visual viewport, so `dvh` never changes, the
// terminal's ResizeObserver stays silent, and the input area ends up behind the keyboard.
// `resizes-content` shrinks the layout viewport instead, at the cost of one PTY resize
// per keyboard open.
export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  interactiveWidget: 'resizes-content',
};

// Inline script to prevent FOUC (Flash of Unstyled Content)
// Runs before React hydration to apply the correct theme class and font scale
const themeScript = `
(function() {
  try {
    var stored = window.electronAPI && window.electronAPI.isElectron && window.electronAPI.uiStorageGetItem
      ? window.electronAPI.uiStorageGetItem('tessera:settings')
      : localStorage.getItem('tessera:settings');
    var settings = stored ? JSON.parse(stored).state.settings : {};
    var theme = settings.theme || 'auto';
    var isDark = theme === 'dark' || (theme === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    if (isDark) document.documentElement.classList.add('dark');
    var scales = ${JSON.stringify(FONT_SCALE_OPTIONS)};
    var migrations = ${JSON.stringify(FONT_SCALE_MIGRATIONS)};
    var raw = typeof settings.fontSize === 'number' ? settings.fontSize : ${DEFAULT_FONT_SCALE};
    if (migrations[raw] !== undefined) raw = migrations[raw];
    var scale = ${DEFAULT_FONT_SCALE};
    if (raw < 2) {
      var best = scales[0];
      var bestDelta = Math.abs(raw - best);
      for (var i = 0; i < scales.length; i++) {
        var d = Math.abs(raw - scales[i]);
        if (d < bestDelta) { best = scales[i]; bestDelta = d; }
      }
      scale = best;
    }
    document.documentElement.style.setProperty('--font-scale', String(scale));
  } catch(e) {}
})();
`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>
        <RendererConsoleBridge />
        <I18nHtmlLang />
        <SessionSummaryHover />
        <ThemeInitializer />
        <TelemetryProvider />
        {children}
        <ElectronCloseDialog />
        {process.env.NODE_ENV === 'development' && <Agentation />}
      </body>
    </html>
  );
}
