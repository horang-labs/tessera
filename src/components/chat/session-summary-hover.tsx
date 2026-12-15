'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useI18n } from '@/lib/i18n';
import { useIsSessionProcessing } from '@/hooks/use-session-processing';
import { useTooltipsEnabled } from '@/hooks/use-tooltips-enabled';
import type { SessionSummary } from '@/lib/session/session-summary';

interface HoverPreview {
  id: string;
  excerpts?: string[];
  x: number;
  y: number;
  card: SessionSummary | null;
}

export function SessionSummaryHover() {
  const enabled = useTooltipsEnabled();
  const { t, language } = useI18n();
  const [preview, setPreview] = useState<HoverPreview | null>(null);
  const tooltip = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!enabled) return;
    let active: HTMLElement | null = null;
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    function dismiss() {
      clearTimeout(timer);
      controller?.abort();
      active = null;
      setPreview(null);
    }
    function track(event: PointerEvent) {
      if (event.pointerType === 'touch') return;
      const row = event.target instanceof Element && !event.target.closest('button,input,textarea,[role=menu]')
        ? event.target.closest<HTMLElement>('[data-summary-session]') : null;
      if (row === active) return;
      dismiss();
      const id = row?.dataset.summarySession;
      if (!id) return;
      active = row;
      const x = event.clientX + 14;
      const y = event.clientY + 16;
      timer = setTimeout(async () => {
        controller = new AbortController();
        try {
          const res = await fetch('/api/sessions/' + encodeURIComponent(id) + '?view=summary', { signal: controller.signal });
          if (!res.ok) return;
          const { card, excerpts } = await res.json();
          if (active === row && row?.isConnected) setPreview({ id, excerpts, card, x, y });
        } catch { /* Navigating or leaving the row cancels the request. */ }
      }, 1000);
    }
    document.addEventListener('pointerover', track);
    document.documentElement.addEventListener('pointerleave', dismiss);
    document.addEventListener('scroll', dismiss, true);
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      dismiss();
      document.removeEventListener('pointerover', track);
      document.documentElement.removeEventListener('pointerleave', dismiss);
      document.removeEventListener('scroll', dismiss, true);
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [enabled]);

  useLayoutEffect(() => {
    const el = tooltip.current;
    if (!el || !preview) return;
    el.style.left = Math.max(8, Math.min(preview.x, window.innerWidth - el.offsetWidth - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(preview.y, window.innerHeight - el.offsetHeight - 8)) + 'px';
  }, [preview]);

  const running = useIsSessionProcessing(preview?.id ?? '');
  if (!enabled || !preview) return null;
  const { card, excerpts } = preview;
  return <div ref={tooltip} role="tooltip" className="pointer-events-none fixed z-[9999] max-w-[min(22rem,94vw)] rounded-lg bg-(--tooltip-bg) p-3 text-xs text-white shadow-lg">
    {running && <div>{t('settings.summary_running')}</div>}
    {card ? <>
      <strong>{card.title}</strong>
      <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
        {(['purpose', 'progress', 'stage', 'remaining'] as const).map(key => card[key] &&
          <div key={key} className="contents"><dt className="opacity-70">{t('settings.summary_' + key)}</dt><dd>{card[key]}</dd></div>)}
      </dl>
      <div className="mt-2 opacity-70">{card.sampled && t('settings.summary_sampled') + ' · '}{new Date(card.updatedAt).toLocaleString(language)}</div>
    </> : excerpts?.length ? <>
      <strong>{t('settings.summary_sampled')}</strong>
      {excerpts.map((text,i) => <p key={i} className="mt-1 line-clamp-3">{text}</p>)}
    </> : t('settings.summary_empty')}
  </div>;
}
