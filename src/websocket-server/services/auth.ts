import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const { project_id: projectId } = require('../../../keys/service_account_key.json');
if (!projectId) throw new Error('project_id is missing from keys/service_account_key.json');

const app = initializeApp({ projectId });

/** Resolves to the Firebase uid the token belongs to, or null when the token can't be trusted. */
export async function verifyLogin(idToken: unknown): Promise<string | null> {
    if (typeof idToken !== 'string' || !idToken) return null;
    try {
        const { uid } = await getAuth(app).verifyIdToken(idToken);
        return uid;
    } catch (error: any) {
        console.warn('Rejected login token:', error?.code ?? error?.message);
        return null;
    }
}
