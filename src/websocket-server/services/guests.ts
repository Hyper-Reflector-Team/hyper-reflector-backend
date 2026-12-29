import { randomUUID } from 'crypto';

import { connectedUsers } from '../state';
import { AugmentedWebSocket, ConnectedUser } from '../types';

const MAX_GUESTS_PER_ADDRESS = 4;

export type Guest = { uid: string; userName: string; ws: AugmentedWebSocket; address: string; currentMatchId?: string };

const guests = new Map<string, Guest>();

/** Null when this address already has too many guests connected. */
export function ensureGuest(ws: AugmentedWebSocket, address: string): Guest | null {
    const existing = ws.guestUid ? guests.get(ws.guestUid) : undefined;
    if (existing) return existing;
    if ([...guests.values()].filter((guest) => guest.address === address).length >= MAX_GUESTS_PER_ADDRESS) return null;

    const guest: Guest = { uid: `guest-${randomUUID()}`, userName: 'Guest', ws, address };
    ws.guestUid = guest.uid;
    guests.set(guest.uid, guest);
    return guest;
}

export function removeGuest(ws: AugmentedWebSocket) {
    if (ws.guestUid) guests.delete(ws.guestUid);
    ws.guestUid = undefined;
}

export const isGuest = (uid: string) => guests.has(uid);

export const getPlayer = (uid: string): ConnectedUser | Guest | undefined => connectedUsers.get(uid) ?? guests.get(uid);

export function setPlayerMatch(uid: string, currentMatchId: string | undefined) {
    const user = connectedUsers.get(uid);
    if (user) connectedUsers.set(uid, { ...user, currentMatchId });
    const guest = guests.get(uid);
    if (guest) guest.currentMatchId = currentMatchId;
}
