'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Star } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { resolveAnchoredSideLeft } from '@/lib/ui/anchored-viewport';
import { useOpenSessionAnywhere } from '@/hooks/use-open-session-anywhere';
import type { FavoriteSessionSummary } from '@/types/session-favorite';
import {
  FILLED_STAR_PROPS,
  SESSION_FAVORITE_COLOR_CLASS,
  toggleSessionFavorite,
} from './session-favorite-controls';

const PANEL_WIDTH = 300;
const PANEL_GAP = 6;

type LoadState =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; favorites: FavoriteSessionSummary[] };

function FavoritesPanel({
  anchorRect,
  triggerRef,
  onClose,
}: {
  anchorRect: DOMRect;
  triggerRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const panelRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [menu, setMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const openSessionAnywhere = useOpenSessionAnywhere();

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/sessions/favorites', { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`status ${response.status}`);
        const body = await response.json() as { favorites?: FavoriteSessionSummary[] };
        setState({ kind: 'ready', favorites: body.favorites ?? [] });
      })
      .catch(() => {
        if (!controller.signal.aborted) setState({ kind: 'error' });
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target)) return;
      if (triggerRef.current?.contains(target)) return;
      onClose();
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (menu) setMenu(null);
      else onClose();
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKey);
    };
  }, [menu, onClose, triggerRef]);

  const handleOpen = useCallback(async (sessionId: string) => {
    if (await openSessionAnywhere(sessionId)) onClose();
  }, [onClose, openSessionAnywhere]);

  const handleRemove = useCallback(async (sessionId: string) => {
    setMenu(null);
    setState((current) => current.kind === 'ready'
      ? { kind: 'ready', favorites: current.favorites.filter((item) => item.id !== sessionId) }
      : current);
    await toggleSessionFavorite(sessionId, false, t('sidebar.favoriteUpdateFailed'));
  }, [t]);

  const style: React.CSSProperties = {
    position: 'fixed',
    bottom: Math.max(8, window.innerHeight - anchorRect.bottom),
    left: resolveAnchoredSideLeft({
      anchorLeft: anchorRect.left,
      anchorRight: anchorRect.right,
      elementWidth: PANEL_WIDTH,
      viewportWidth: window.innerWidth,
      gap: PANEL_GAP,
    }),
    width: PANEL_WIDTH,
  };

  const favorites = state.kind === 'ready' ? state.favorites : [];

  return createPortal(
    <div
      ref={panelRef}
      style={style}
      className="z-[9999] rounded-lg border border-(--divider) bg-(--sidebar-bg) shadow-2xl"
      data-testid="session-favorites-panel"
    >
      <div className="flex items-center gap-2 border-b border-(--divider) px-3 py-2.5">
        <Star {...FILLED_STAR_PROPS} className={cn('h-3.5 w-3.5', SESSION_FAVORITE_COLOR_CLASS)} aria-hidden="true" />
        <h3 className="text-sm font-semibold text-(--text-primary)">{t('sidebar.favorites')}</h3>
        {state.kind === 'ready' && (
          <span className="text-xs tabular-nums text-(--text-muted)">{favorites.length}</span>
        )}
      </div>

      <div className="max-h-[400px] overflow-y-auto py-1">
        {state.kind === 'loading' ? (
          <p className="px-3 py-6 text-center text-xs text-(--text-muted)">{t('common.loading')}</p>
        ) : state.kind === 'error' ? (
          <p className="px-3 py-6 text-center text-xs text-(--error)">{t('sidebar.favoritesLoadFailed')}</p>
        ) : favorites.length === 0 ? (
          <div className="px-4 py-8 text-center" data-testid="session-favorites-empty">
            <Star className="mx-auto mb-2 h-6 w-6 text-(--text-muted) opacity-50" aria-hidden="true" />
            <p className="text-sm text-(--text-secondary)">{t('sidebar.noFavorites')}</p>
            <p className="mt-1 text-xs text-(--text-muted)">{t('sidebar.noFavoritesHint')}</p>
          </div>
        ) : (
          favorites.map((favorite) => (
            <button
              key={favorite.id}
              type="button"
              onClick={() => void handleOpen(favorite.id)}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ x: event.clientX, y: event.clientY, sessionId: favorite.id });
              }}
              className="flex w-full items-start gap-2 px-3 py-2 text-left transition-colors hover:bg-(--sidebar-hover)"
              data-testid={`session-favorites-item-${favorite.id}`}
            >
              <Star
                {...FILLED_STAR_PROPS}
                className={cn('mt-0.5 h-3 w-3 shrink-0', SESSION_FAVORITE_COLOR_CLASS)}
                aria-hidden="true"
              />
              <span className="min-w-0 flex-1">
                <span className="line-clamp-2 text-[0.8125rem] leading-snug text-(--sidebar-text-active)">
                  {favorite.title}
                </span>
                {favorite.projectName && (
                  <span className="block truncate text-[0.6875rem] text-(--text-muted)">
                    {favorite.projectName}
                  </span>
                )}
              </span>
            </button>
          ))
        )}
      </div>

      {menu && (
        <div
          className="fixed z-[10000] min-w-[160px] rounded-lg border border-(--divider) bg-(--sidebar-bg) py-1 shadow-[0_8px_32px_rgba(0,0,0,0.24)]"
          style={{ left: menu.x, top: menu.y }}
          onMouseDown={(event) => event.stopPropagation()}
        >
          <button
            {...telemetryClickAttributes('task.favorite_toggle', 'sidebar')}
            type="button"
            onClick={() => void handleRemove(menu.sessionId)}
            className="flex h-8 w-full items-center gap-2 px-3 text-left text-[0.75rem] text-(--sidebar-text-active) transition-colors hover:bg-(--sidebar-hover)"
            data-testid="session-favorites-remove"
          >
            <Star {...FILLED_STAR_PROPS} className={cn('h-3.5 w-3.5', SESSION_FAVORITE_COLOR_CLASS)} />
            <span>{t('sidebar.removeFavorite')}</span>
          </button>
        </div>
      )}
    </div>,
    document.body,
  );
}

/** Project strip button that lists starred Sessions from every Project. */
export function SessionFavoritesButton() {
  const { t } = useI18n();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [anchorRect, setAnchorRect] = useState<DOMRect | null>(null);
  const close = useCallback(() => setAnchorRect(null), []);
  const label = t('sidebar.favorites');

  return (
    <>
      <Tooltip content={label} delay={300}>
        <Button
          {...telemetryClickAttributes('sidebar.favorites.open', 'sidebar')}
          ref={buttonRef}
          variant="ghost"
          size="icon-lg"
          className="rounded-none max-sm:!w-8 max-sm:!h-8 max-sm:!min-w-0 max-sm:!min-h-0"
          onClick={() => {
            setAnchorRect((current) => current
              ? null
              : buttonRef.current?.getBoundingClientRect() ?? null);
          }}
          aria-label={label}
          aria-expanded={anchorRect !== null}
          data-testid="project-strip-favorites"
        >
          <Star className="w-5 h-5 max-sm:w-3.5 max-sm:h-3.5" />
        </Button>
      </Tooltip>
      {anchorRect && (
        <FavoritesPanel anchorRect={anchorRect} triggerRef={buttonRef} onClose={close} />
      )}
    </>
  );
}
