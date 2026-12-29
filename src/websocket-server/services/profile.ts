import axios from 'axios';

import { connectedUsers, lobbies, rankQueue } from '../state';
import { ConnectedUser } from '../types';
import { broadcastUserListForUser } from './lobby';

const serverInfo = require('../../../keys/server.ts');

const REQUEST_TIMEOUT_MS = 3000;
const FIRST_RETRY_MS = 2000;
const MAX_RETRY_MS = 5 * 60_000;
const DEFAULT_ELO = 1200;

export type Profile = Pick<
    ConnectedUser,
    'userName' | 'userProfilePic' | 'userTitle' | 'accountElo' | 'countryCode' | 'winStreak'
> & { rpsElo: number; longestWinStreak: number; knownAliases: string[]; profileLoaded: boolean };

export const PLACEHOLDER_PROFILE: Profile = {
    userName: 'Player',
    accountElo: DEFAULT_ELO,
    rpsElo: DEFAULT_ELO,
    winStreak: 0,
    longestWinStreak: 0,
    knownAliases: [],
    profileLoaded: false,
};

const newestLoad = new WeakMap<object, number>();

const numberOr = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/** The saved profile, or null when the API can't be reached or has no such player. */
export async function fetchProfile(uid: string): Promise<Profile | null> {
    try {
        const { data } = await axios.post(
            `http://${serverInfo.COTURN_IP}:${serverInfo.API_PORT}/get-user-server`,
            { userUID: uid },
            { headers: { Authorization: `Bearer ${serverInfo.SERVER_SECRET}` }, timeout: REQUEST_TIMEOUT_MS }
        );
        if (data?.uid !== uid) return null;
        return {
            userName: data.userName || PLACEHOLDER_PROFILE.userName,
            userProfilePic: data.userProfilePic ?? undefined,
            userTitle: data.userTitle ?? undefined,
            accountElo: numberOr(data.accountElo, DEFAULT_ELO),
            rpsElo: numberOr(data.rpsElo, DEFAULT_ELO),
            winStreak: numberOr(data.winStreak, 0),
            longestWinStreak: numberOr(data.longestWinStreak, 0),
            knownAliases: Array.isArray(data.knownAliases) ? data.knownAliases : [],
            countryCode: data.countryCode,
            profileLoaded: true,
        };
    } catch (error: any) {
        console.warn(`Could not load the profile of ${uid}:`, error.message);
        return null;
    }
}

function applyProfile(user: ConnectedUser, profile: Profile) {
    const { uid } = user;
    const updated = { ...user, ...profile, countryCode: user.countryCode ?? profile.countryCode };
    connectedUsers.set(uid, updated);
    for (const lobby of lobbies.values()) {
        if (lobby.has(uid)) lobby.set(uid, { ...updated });
    }
    const queued = rankQueue.get(uid);
    if (queued) queued.elo = profile.accountElo ?? DEFAULT_ELO;
    broadcastUserListForUser(uid);
}

/** Reloads a connected player's profile, retrying until it works, they leave, or a newer reload takes over. */
export async function refreshProfile(uid: string, retryMs = FIRST_RETRY_MS) {
    const ws = connectedUsers.get(uid)?.ws;
    if (!ws) return;
    const load = (newestLoad.get(ws) ?? 0) + 1;
    newestLoad.set(ws, load);

    const profile = await fetchProfile(uid);
    const user = connectedUsers.get(uid);
    if (user?.ws !== ws || newestLoad.get(ws) !== load) return;
    if (profile) return applyProfile(user, profile);
    retryProfile(uid, retryMs);
}

export function retryProfile(uid: string, retryMs = FIRST_RETRY_MS) {
    const ws = connectedUsers.get(uid)?.ws;
    if (!ws) return;
    const load = newestLoad.get(ws);
    setTimeout(() => {
        if (connectedUsers.get(uid)?.ws !== ws || newestLoad.get(ws) !== load) return;
        void refreshProfile(uid, Math.min(retryMs * 2, MAX_RETRY_MS));
    }, retryMs).unref();
}
