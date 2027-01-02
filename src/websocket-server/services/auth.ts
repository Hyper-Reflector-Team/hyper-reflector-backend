import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

const { project_id: projectId } = require('../../../keys/service_account_key.json');
if (!projectId) throw new Error('project_id is missing from keys/service_account_key.json');

const app = initializeApp({ projectId });

type Login = { uid: string | null; isBadToken: boolean };

/** The Firebase uid the token belongs to, or null when the token can't be trusted. */
export async function verifyLogin(idToken: unknown): Promise<Login> {
    if (typeof idToken !== 'string' || !idToken) return { uid: null, isBadToken: true };
    try {
        const { uid } = await getAuth(app).verifyIdToken(idToken);
        return { uid, isBadToken: false };
    } catch (error: any) {
        console.warn('Rejected login token:', error?.code ?? error?.message);
        // When Google can't be reached, that isn't the player's fault.
        return { uid: null, isBadToken: !/fetching public keys/i.test(error?.message ?? '') };
    }
}
