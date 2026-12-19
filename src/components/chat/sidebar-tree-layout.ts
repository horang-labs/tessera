/**
 * Shared horizontal grid for the List sidebar tree, modelled on a file explorer.
 *
 * Every row is `[twistie][icon][label]` inside the same gutter. Expandable rows
 * draw a chevron in the twistie slot; leaf rows keep the slot empty so labels
 * on one level stay aligned. Each level adds exactly one 12px indent, and the
 * child container draws an indent guide under the parent row's chevron:
 * gutter 8px + half the 14px twistie - 12px indent = 3px.
 */
export const SIDEBAR_TREE_ROW_GUTTER = 'mx-0 px-2';
export const SIDEBAR_TREE_ROW_SPACING = 'gap-1.5 py-1';
export const SIDEBAR_TREE_CHILD_INDENT = 'ml-3';
export const SIDEBAR_TREE_TWISTIE_SLOT = 'flex h-3.5 w-3.5 shrink-0 items-center justify-center';
export const SIDEBAR_TREE_LEADING_SLOT = 'flex h-3.5 w-3.5 shrink-0 items-center justify-center';
/**
 * Row titles wrap to at most two lines (as Kanban cards do). Everything beside
 * the title pins to its first line, so one-line rows render exactly as before
 * and two-line rows keep their icons and badges at the top. The first line is
 * 0.8125rem × leading-snug (1.375) = 1.1171875rem tall; a 14px (0.875rem) slot
 * sits centered in it with a (1.1171875 - 0.875) / 2 rem top margin.
 */
export const SIDEBAR_TREE_TITLE_CLAMP = 'sidebar-tree-title line-clamp-2 break-keep [overflow-wrap:anywhere]';
export const SIDEBAR_TREE_FIRST_LINE_SLOT = 'self-start mt-[0.12109375rem]';
export const SIDEBAR_TREE_FIRST_LINE_BOX = 'self-start h-[1.1171875rem]';
export const SIDEBAR_TREE_INDENT_GUIDE =
  'pointer-events-none absolute inset-y-0 left-[3px] w-px bg-(--divider)';
export const SIDEBAR_TREE_CHEVRON =
  'h-3.5 w-3.5 text-(--text-muted) transition-transform duration-150';
export const SIDEBAR_TREE_WORKTREE_CARD_CHILD_BRANCH = 'ml-2';
export const SIDEBAR_TREE_WORKTREE_CHILD_CONNECTOR_OFFSET = 'left-0';
