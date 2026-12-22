/** A starred Session as listed by GET /api/sessions/favorites. */
export interface FavoriteSessionSummary {
  id: string;
  title: string;
  projectId: string;
  projectName: string | null;
  taskId: string | null;
  provider: string;
  favoritedAt: string;
}
