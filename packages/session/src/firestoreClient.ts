import type { Firestore } from '@google-cloud/firestore';
import { env } from '@reaatech/agent-mesh';

let firestore: Firestore | null = null;

export async function getFirestore(): Promise<Firestore> {
  if (!firestore) {
    const { Firestore: FirestoreClient } = await import('@google-cloud/firestore');
    firestore = new FirestoreClient({
      projectId: env.GOOGLE_CLOUD_PROJECT,
      databaseId: env.FIRESTORE_DATABASE,
    });
  }
  return firestore;
}

export function resetFirestore(): void {
  firestore = null;
}
