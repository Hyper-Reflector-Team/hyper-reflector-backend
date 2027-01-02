import axios from 'axios';

import { connectedUsers, lobbies, rankQueue } from '../state';
import { ConnectedUser, Punishment, Role } from '../types';
import { isTracked, updateAddressBlock } from './bans';
import { broadcastUserListForUser } from './lobby';
import { API_URL } from '../config';

const serverInfo = require('../../../keys/server.ts');
const { hasPriority, isStaff, roleOf } = require('../../shared/roles');

const REQUEST_TIMEOUT_MS = 3000;
const FIRST_RETRY_MS = 2000;
const MAX_RETRY_MS = 5 * 60_000;
const DEFAULT_ELO = 1200;

export type Profile = Pick<
    ConnectedUser,
    'userName' | 'tag' | 'userProfilePic' | 'userTitle' | 'accountElo' | 'countryCode' | 'winStreak'
> & { rpsElo: number; longestWinStreak: number; knownAliases: string[]; profileLoaded: boolean; isPriority: boolean } & {
    role: Role;
    isModerator: boolean;
    mute: Punishment | null;
};
export type LoadedProfile = { profile: Profile; ban: Punishment | null };

export const PLACEHOLDER_PROFILE: Profile = {
    userName: 'Player',
    accountElo: DEFAULT_ELO,
    rpsElo: DEFAULT_ELO,
    winStreak: 0,
    longestWinStreak: 0,
    knownAliases: [],
    profileLoaded: false,
    isPriority: false,
    role: 'user',
    isModerator: false,
    mute: null,
};

const newestLoad = new WeakMap<object, number>();

const numberOr = (value: unknown, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback;

/** The saved profile, or null when the API can't be reached or has no such player. */
export async function fetchProfile(uid: string): Promise<LoadedProfile | null> {
    try {
        const { data } = await axios.post(
            `${API_URL}/get-user-server`,
            { userUID: uid },
            { headers: { Authorization: `Bearer ${serverInfo.SERVER_SECRET}` }, timeout: REQUEST_TIMEOUT_MS }
        );
        if (data?.uid !== uid) return null;
        const role: Role = roleOf(data);
        const profile = {
            userName: data.userName || PLACEHOLDER_PROFILE.userName,
            tag: typeof data.tag === 'string' ? data.tag : undefined,
            userProfilePic: data.userProfilePic ?? undefined,
            userTitle: data.userTitle ?? undefined,
            accountElo: numberOr(data.accountElo, DEFAULT_ELO),
            rpsElo: numberOr(data.rpsElo, DEFAULT_ELO),
            winStreak: numberOr(data.winStreak, 0),
            longestWinStreak: numberOr(data.longestWinStreak, 0),
            knownAliases: Array.isArray(data.knownAliases) ? data.knownAliases : [],
            countryCode: data.countryCode,
            profileLoaded: true,
            isPriority: hasPriority(data),
            role,
            isModerator: isStaff(role),
            mute: data.mute ?? null,
        };
        return { profile, ban: data.ban ?? null };
    } catch (error: any) {
        console.warn(`Could not load the profile of ${uid}:`, error.message);
        return null;
    }
}

type RightsListener = (uid: string, ban: Punishment | null) => void;
let onRightsLoaded: RightsListener = () => {};

/** Called after a connected player's role, mute or ban was loaded again. */
export function onRightsChange(listener: RightsListener) {
    onRightsLoaded = listener;
}

/** Tells the app what its player may do. Only that player gets this. */
export function sendRights({ ws, role, mute }: ConnectedUser) {
    const shownMute = mute && { until: mute.until, reason: mute.reason };
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: 'rights', role: role ?? 'user', mute: shownMute ?? null }));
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
    if (!ws) {
        const loaded = isTracked(uid) ? await fetchProfile(uid) : null;
        if (loaded) updateAddressBlock(uid, loaded.ban);
        return;
    }
    const load = (newestLoad.get(ws) ?? 0) + 1;
    newestLoad.set(ws, load);

    const loaded = await fetchProfile(uid);
    const user = connectedUsers.get(uid);
    if (user?.ws !== ws || newestLoad.get(ws) !== load) return;
    if (loaded) {
        applyProfile(user, loaded.profile);
        onRightsLoaded(uid, loaded.ban);
        return;
    }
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
