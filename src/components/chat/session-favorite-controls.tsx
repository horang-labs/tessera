'use client';

import { Star } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';
import { useSessionStore } from '@/stores/session-store';
import { toast } from '@/stores/notification-store';

/** Favorites use the same warm yellow everywhere: row mark, menu item, filter. */
export const SESSION_FAVORITE_COLOR_CLASS = 'text-(--warning)';

/** Star or unstar a Session, telling the user when the server refused. */
export async function toggleSessionFavorite(
  sessionId: string,
  favorite: boolean,
  failureMessage: string,
): Promise<void> {
  const ok = await useSessionStore.getState().setSessionFavorite(sessionId, favorite);
  if (!ok) toast.error(failureMessage);
}

/**
 * Lucide icons render `fill="none"`, and a global `svg[fill="none"]` rule can
 * override the `fill-current` class, so a filled star sets the attribute itself.
 */
export const FILLED_STAR_PROPS = { fill: 'currentColor' } as const;

/** Mark on a starred row. Starring itself happens from the row's context menu. */
export function SessionFavoriteMark({ className, testId }: { className?: string; testId?: string }) {
  const { t } = useI18n();
  return (
    <Star
      {...FILLED_STAR_PROPS}
      role="img"
      aria-label={t('sidebar.favorites')}
      className={cn('h-3 w-3 shrink-0', SESSION_FAVORITE_COLOR_CLASS, className)}
      data-testid={testId}
    />
  );
}
