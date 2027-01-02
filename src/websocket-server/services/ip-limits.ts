// Limits for everyone behind one IP address together, so extra accounts or connections don't get around them.
// They are loose because a household or a local tournament shares one address.
import { IP_LIMITS, IP_LIMIT_SCALE, RATE_LIMITED_CLOSE_CODE } from '../config';
import { AugmentedWebSocket } from '../types';
import { limitFactor } from './priority';
import { createRateLimiter } from './rate-limit';

const MINUTE_MS = 60_000;
/** Going this many times over the message limit closes the connection. */
const FLOOD_FACTOR = 3;

const connections = new Map<string, Set<AugmentedWebSocket>>();

/** Limits double while a priority user is logged in from the address. */
const addressFactor = (address: string) =>
    Math.max(1, ...[...(connections.get(address) ?? [])].map(({ uid }) => (uid ? limitFactor(uid) : 1)));

const scaled = (limit: number) => Math.ceil(limit * IP_LIMIT_SCALE);
const limiter = (limit: number, windowMs: number) => createRateLimiter(scaled(limit), windowMs, addressFactor);

const newConnections = limiter(IP_LIMITS.connectionsPerMinute, MINUTE_MS);
const messages = limiter(IP_LIMITS.messagesPer10s, 10_000);
export const failedLogins = limiter(IP_LIMITS.failedLoginsPer10Min, 10 * MINUTE_MS);
export const lobbyChat = limiter(IP_LIMITS.chatPer10s, 10_000);
export const newLobbies = limiter(IP_LIMITS.newLobbiesPer10Min, 10 * MINUTE_MS);

export const maxStreamsWatched = (address: string) => scaled(IP_LIMITS.streamsWatched) * addressFactor(address);

export const closeRateLimited = (ws: AugmentedWebSocket) => ws.close(RATE_LIMITED_CLOSE_CODE, 'rate limited');

/** Counts a new connection. False when this address has to wait. */
export function admitConnection(ws: AugmentedWebSocket, address: string): boolean {
    const open = connections.get(address) ?? new Set<AugmentedWebSocket>();
    if (newConnections.isBlocked(address) || open.size >= scaled(IP_LIMITS.connections) * addressFactor(address)) return false;
    newConnections.hit(address);
    ws.address = address;
    connections.set(address, open.add(ws));
    ws.once('close', () => {
        open.delete(ws);
        if (!open.size && connections.get(address) === open) connections.delete(address);
    });
    return true;
}

/** Counts a message. False when it should be ignored. */
export function admitMessage(ws: AugmentedWebSocket): boolean {
    const address = ws.address!;
    const isBlocked = messages.isBlocked(address);
    const hits = messages.hit(address);
    if (!isBlocked) return true;
    if (hits > scaled(IP_LIMITS.messagesPer10s) * addressFactor(address) * FLOOD_FACTOR) closeRateLimited(ws);
    return false;
}
