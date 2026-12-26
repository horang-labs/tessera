import { useEffect, useRef, type RefObject } from 'react';
import { findRevealTarget } from './sidebar-reveal';

/**
 * Keeps the highlighted Session findable in the list: whenever the selection or
 * what the list shows changes, its row is scrolled into view.
 *
 * Rows can arrive after the selection does (tasks load per Project), so a reveal
 * stays pending and is retried when `listVersion` changes. Once done, later list
 * updates never move a list the user has scrolled since.
 */
export function useRevealActiveSession(options: {
  scrollAreaRef: RefObject<HTMLElement | null>;
  sessionId: string | null;
  /** Changes when the user looks at a different selection, scope, or filter. */
  revealKey: string;
  /** Changes when rows may have appeared. */
  listVersion: unknown;
  /**
   * Opens the collapsed groups that keep the row from rendering. Returns whether
   * the row's place is known; a false result is retried on the next list change.
   */
  expandAncestors: (sessionId: string) => boolean;
  /** Header standing in for the row while the user keeps its Worktree collapsed. */
  findCollapsedTaskId: (sessionId: string) => string | null;
}): void {
  const { scrollAreaRef, sessionId, revealKey, listVersion } = options;
  const callbacksRef = useRef(options);
  useEffect(() => {
    callbacksRef.current = options;
  });
  const progressRef = useRef({ revealKey: '', revealed: false, expanded: false });

  useEffect(() => {
    if (progressRef.current.revealKey !== revealKey) {
      progressRef.current = { revealKey, revealed: false, expanded: false };
    }
    const progress = progressRef.current;
    if (!sessionId || progress.revealed) return;

    const reveal = (): boolean => {
      const area = scrollAreaRef.current;
      if (!area) return false;
      const target = findRevealTarget(
        area,
        sessionId,
        callbacksRef.current.findCollapsedTaskId(sessionId),
      );
      if (!target) return false;
      if (!target.visible) target.element.scrollIntoView({ behavior: 'instant', block: 'center' });
      progress.revealed = true;
      return true;
    };

    if (reveal()) return;
    // Once per selection: a group the user collapses again stays collapsed.
    if (!progress.expanded) progress.expanded = callbacksRef.current.expandAncestors(sessionId);
    // The expanded group renders on the next commit.
    const frame = requestAnimationFrame(() => { reveal(); });
    return () => cancelAnimationFrame(frame);
  }, [listVersion, revealKey, scrollAreaRef, sessionId]);
}
