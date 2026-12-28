'use client';

import type { CSSProperties, ReactNode } from 'react';
import { useI18n } from '@/lib/i18n';
import { cn } from '@/lib/utils';
import type { SessionTabState } from '@/lib/workspace-tabs/session-tab-state';
import { SIDEBAR_TREE_FIRST_LINE_BOX, SIDEBAR_TREE_TITLE_CLAMP } from './sidebar-tree-layout';

/**
 * Title and trailing marks (diff, worktree, status) of a List sidebar row.
 *
 * The marks float in the first line's corner, so a wrapped title gets the full
 * row width from its second line on. Beside a goal ticker, which needs the
 * title at its own width, they keep a column of their own.
 */
export function SidebarRowTitle({
  title,
  tabState,
  grouped = false,
  className,
  style,
  trailing,
  ticker,
  children,
}: {
  title: string;
  tabState: SessionTabState;
  /** The row stands for several Sessions listed below it. */
  grouped?: boolean;
  className?: string;
  style?: CSSProperties;
  trailing?: ReactNode;
  ticker?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const tabDescription = tabState === 'closed' ? undefined : t(grouped
    ? (tabState === 'current' ? 'sessionTabs.containsCurrent' : 'sessionTabs.containsOpen')
    : (tabState === 'current' ? 'sessionTabs.currentDescription' : 'sessionTabs.openDescription'));

  return (
    <>
      <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
        <span
          className={cn(
            'min-w-0 text-[0.8125rem] leading-snug',
            SIDEBAR_TREE_TITLE_CLAMP,
            ticker ? 'flex-initial' : 'basis-full',
          )}
        >
          {/* A hair shorter than the line, or rounding makes line two dodge it too.
              `mr-0.5` keeps corner badges inside the clamp's clipping box. */}
          {!ticker && trailing && (
            <span className="float-right ml-1.5 mr-0.5 mt-px flex h-4 items-center">{trailing}</span>
          )}
          <span
            data-session-tab-current={tabState === 'current'}
            // Brightness tells an open tab from a closed one; a label would take
            // width from the title.
            className={cn(
              'session-tab-title sidebar-tree-title',
              tabState !== 'closed' && 'text-(--sidebar-text-active)',
              className,
            )}
            style={style}
          >
            {title}
          </span>
          {tabDescription && <span className="sr-only">{tabDescription}</span>}
        </span>
        {ticker}
        {children}
      </span>
      {ticker && trailing && (
        <span className={cn('flex shrink-0 items-center', SIDEBAR_TREE_FIRST_LINE_BOX)}>{trailing}</span>
      )}
    </>
  );
}
