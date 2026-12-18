import { collectionExists, getCollections } from '@/lib/db/collections';
import type { ControlCollectionSource } from './service';

/** Read the Collections the user made in the app, always scoped to one Project. */
export function createDatabaseControlCollectionSource(): ControlCollectionSource {
  return {
    list: (projectId) => getCollections(projectId).map((collection) => ({
      collectionId: collection.id,
      projectId: collection.project_id,
      label: collection.label,
      color: collection.color,
    })),
    exists: (projectId, collectionId) => collectionExists(collectionId, projectId),
  };
}
