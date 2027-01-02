// Keeps banned players out, and for a while everyone else logging in from their address too, so a new
// account doesn't get them straight back in. That part is short because addresses get shared and reassigned.
import { BANNED_CLOSE_CODE } from '../config';
import { AugmentedWebSocket, Punishment } from '../types';

const { isActive } = require('../../shared/punishment');

const DAY_MS = 24 * 60 * 60_000;
const CLOSE_GRACE_MS = 2_000;

const lastSeen = new Map<string, { address: string; at: number }>();
/** Banned player -> the addresses blocked because of them. */
const blocks = new Map<string, { until: number; addresses: Set<string> }>();

setInterval(() => {
    const now = Date.now();
    for (const [uid, { at }] of lastSeen) if (now - at > DAY_MS) lastSeen.delete(uid);
    for (const [uid, { until }] of blocks) if (until <= now) blocks.delete(uid);
}, 10 * 60_000).unref();

export const rememberAddress = (uid: string, address: string) => lastSeen.set(uid, { address, at: Date.now() });

/** Whether a changed ban could matter for this player while they are offline. */
export const isTracked = (uid: string) => lastSeen.has(uid) || blocks.has(uid);

/** Blocks or frees the player's address, depending on whether they are banned now. */
export function updateAddressBlock(uid: string, ban: Punishment | null, address = lastSeen.get(uid)?.address) {
    if (!isActive(ban)) return blocks.delete(uid);
    const until = Math.min(ban!.at + DAY_MS, ban!.until ?? Infinity);
    if (!address || until <= Date.now()) return;
    blocks.set(uid, { until, addresses: (blocks.get(uid)?.addresses ?? new Set()).add(address) });
}

/** When the address is free again, or null when it isn't blocked. */
export function addressBlockedUntil(address: string): number | null {
    const now = Date.now();
    const ends = [...blocks.values()].filter(({ until, addresses }) => until > now && addresses.has(address)).map(({ until }) => until);
    return ends.length ? Math.max(...ends) : null;
}

type BanNotice = { until: number | null; reason?: string; isNetwork?: boolean };

export function closeBanned(ws: AugmentedWebSocket, { until, reason, isNetwork = false }: BanNotice) {
    ws.isBanned = true;
    ws.send(JSON.stringify({ type: 'banned', until, reason, isNetwork }));
    ws.close(BANNED_CLOSE_CODE, 'banned');
    setTimeout(() => ws.terminate(), CLOSE_GRACE_MS).unref();
}
