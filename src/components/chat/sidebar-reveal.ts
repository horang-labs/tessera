export interface RevealTarget {
  element: Element;
  visible: boolean;
}

/**
 * The row to reveal for a Session. Recent Work repeats rows that also sit in
 * their Collection: one already on screen wins so a click never moves the list,
 * and otherwise the Collection row, rendered last, shows where it belongs.
 */
export function findRevealTarget(
  area: Element,
  sessionId: string,
  collapsedTaskId: string | null,
): RevealTarget | null {
  const rows = [
    ...area.querySelectorAll(`[data-session-range-id="${CSS.escape(sessionId)}"]`),
    ...(collapsedTaskId
      ? area.querySelectorAll(`[data-testid="${CSS.escape(`collection-task-${collapsedTaskId}`)}"]`)
      : []),
  ];
  if (rows.length === 0) return null;
  const bounds = area.getBoundingClientRect();
  const onScreen = rows.find((row) => {
    const rect = row.getBoundingClientRect();
    return rect.height > 0 && rect.top >= bounds.top && rect.bottom <= bounds.bottom;
  });
  return onScreen
    ? { element: onScreen, visible: true }
    : { element: rows[rows.length - 1]!, visible: false };
}
