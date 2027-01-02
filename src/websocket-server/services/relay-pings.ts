// Lets apps measure pings to each other through Cloudflare, so nobody has to show their address. This only
// hands out logins and relay addresses, and remembers the results for ranked matches.
import { isIPv4 } from 'net';
import WebSocket from 'ws';

import { connectedUsers } from '../state';
import { RelayPing } from '../types';
import { broadcastUserListForUser } from './lobby';
import { createRateLimiter } from './rate-limit';
import { getRelayLogin } from './relay-status';

const { RelayUnavailableError } = require('../../shared/relay-login');

/** The app replaces it before it runs out. Revoked logins can still open new connections, so this has to be short. */
export const LOGIN_SECONDS = 10 * 60;
const MAX_PING_MS = 5000;
const MAX_RESULTS = 100;
const MAX_KNOWN_PINGS = 500;
const WARN_EVERY_MS = 10 * 60_000;
const PRIVATE_ADDRESS = /^(0|10|127|169\.254|172\.(1[6-9]|2\d|3[01])|192\.168|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|2(2[4-9]|[34]\d|5[0-5]))\./;

const logins = createRateLimiter(10, 10 * 60_000);
const addressChanges = createRateLimiter(10, 10 * 60_000);
let warnedAt = 0;

function warn(message: string) {
    if (Date.now() - warnedAt < WARN_EVERY_MS) return;
    warnedAt = Date.now();
    console.warn(message);
}

async function sendLogin(uid: string) {
    const ws = connectedUsers.get(uid)?.ws;
    const reply = (data: object) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(data));
    if (logins.isBlocked(uid)) return reply({ type: 'relay-ping-unavailable' });
    logins.hit(uid);
    try {
        const login = await getRelayLogin(LOGIN_SECONDS, uid);
        reply({ type: 'relay-ping-login', login, seconds: LOGIN_SECONDS });
    } catch (err) {
        if (!(err instanceof RelayUnavailableError)) throw err;
        warn((err as Error).message);
        reply({ type: 'relay-ping-unavailable' });
    }
}

/** Apps send packets there, so it must not point into anyone's own network. */
export function isRelayAddress(address: unknown): address is string {
    if (typeof address !== 'string') return false;
    const [ip, port, extra] = address.split(':');
    return isIPv4(ip) && !PRIVATE_ADDRESS.test(ip) && /^\d{4,5}$/.test(port ?? '') && Number(port) >= 1024
        && Number(port) <= 65535 && extra === undefined;
}

function setAddress(uid: string, address: unknown) {
    const user = connectedUsers.get(uid);
    const pingRelay = isRelayAddress(address) ? address : undefined;
    if (!user || user.pingRelay === pingRelay || addressChanges.isBlocked(uid)) return;
    addressChanges.hit(uid);
    connectedUsers.set(uid, { ...user, pingRelay });
    broadcastUserListForUser(uid);
}

function saveResults(uid: string, results: unknown) {
    const user = connectedUsers.get(uid);
    if (!user || !Array.isArray(results)) return;
    const pings = new Map(user.relayPings);
    for (const { id, ping } of results.slice(0, MAX_RESULTS).map((entry) => (entry ?? {}) as Partial<RelayPing>)) {
        if (typeof id !== 'string' || id === uid || !connectedUsers.has(id)) continue;
        if (typeof ping !== 'number' || !(ping > 0 && ping <= MAX_PING_MS)) continue;
        pings.delete(id);
        pings.set(id, Math.round(ping));
    }
    connectedUsers.set(uid, { ...user, relayPings: new Map([...pings].slice(-MAX_KNOWN_PINGS)) });
}

/** What either of them measured. The slower one counts when they disagree. */
export function measuredPing(a: string, b: string): number | null {
    const known = [connectedUsers.get(a)?.relayPings?.get(b), connectedUsers.get(b)?.relayPings?.get(a)];
    const pings = known.filter((ping) => ping !== undefined);
    return pings.length ? Math.max(...pings) : null;
}

export function handleRelayPingMessage(uid: string, message: { type: string; [key: string]: unknown }): boolean | Promise<unknown> {
    switch (message.type) {
        case 'relay-ping-login': return sendLogin(uid);
        case 'relay-ping-address': setAddress(uid, message.address); return true;
        case 'relay-ping-results': saveResults(uid, message.pings); return true;
        default: return false;
    }
}
