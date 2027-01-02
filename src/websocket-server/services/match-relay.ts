// Matches travel through Cloudflare, so players never see each other's address. Each player gets a login of
// their own, tells us where they can be reached at Cloudflare, and is then told the same about the opponent.
import WebSocket from 'ws';

import { connectedUsers } from '../state';
import { createRateLimiter } from './rate-limit';
import { isRelayAddress, LOGIN_SECONDS } from './relay-pings';
import { getRelayLogin, relayErrorCode } from './relay-status';

const serverInfo = require('../../../keys/server.ts');
const { requireMatchSecret, verifyMatchTicket } = require('../../shared/match-ticket');

const MATCH_SECRET = requireMatchSecret(serverInfo);
/** A session can outlast its ticket. */
const TICKET_GRACE_MS = 8 * 60 * 60_000;

type Login = { username: string; credential: string };
export type RelayLogins = [Login, Login];
type MatchLogins = { logins: RelayLogins; errors?: undefined } | { errors: [string, string]; logins?: undefined };

const swaps = new Map<string, { uids: string[]; addresses: Map<string, string> }>();
const renewals = createRateLimiter(15, 10 * 60_000);

function send(uid: string, payload: object) {
    const ws = connectedUsers.get(uid)?.ws;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

/** One login per player, or what to tell each of them. A match must not start without the logins. */
export async function createMatchLogins(uids: [string, string]): Promise<MatchLogins> {
    const results = await Promise.allSettled(uids.map((uid) => getRelayLogin(LOGIN_SECONDS, uid)));
    const [first, second] = results;
    if (first.status === 'fulfilled' && second.status === 'fulfilled') return { logins: [first.value, second.value] };
    const codes = results.map((result) => (result.status === 'rejected' ? relayErrorCode(result.reason) : null));
    console.warn(`Match not started: ${codes.filter(Boolean).join(', ')}`);
    const general = codes.find((code) => code && code !== 'relay-player-limit');
    const errors = codes.map((code) => general ?? code ?? 'relay-opponent-limit');
    return { errors: errors as [string, string] };
}

export function beginAddressSwap(matchId: string, uids: string[]) {
    swaps.set(matchId, { uids, addresses: new Map() });
}

export function setMatchAddress(uid: string, matchId: unknown, address: unknown) {
    const swap = swaps.get(String(matchId));
    if (!swap?.uids.includes(uid) || swap.addresses.has(uid) || !isRelayAddress(address)) return;
    swap.addresses.set(uid, address);
    if (swap.addresses.size < swap.uids.length) return;
    swap.uids.forEach((player, index) => {
        send(player, { type: 'match-relay-ready', matchId, address: swap.addresses.get(swap.uids[1 - index]) });
    });
}

export const endAddressSwap = (matchId: string) => swaps.delete(matchId);

/** The ticket is enough, so a match survives a restart of this server. */
export async function renewMatchLogin(uid: string, ticket: unknown) {
    let claims: any = null;
    try {
        claims = verifyMatchTicket(ticket, MATCH_SECRET, Date.now() - TICKET_GRACE_MS);
    } catch {
        // Not a ticket at all.
    }
    if (claims?.uid !== uid || renewals.isBlocked(uid)) return;
    renewals.hit(uid);
    const { matchId } = claims;
    try {
        send(uid, { type: 'match-relay-login', matchId, login: await getRelayLogin(LOGIN_SECONDS, uid) });
    } catch (error) {
        send(uid, { type: 'match-relay-refused', matchId, reason: relayErrorCode(error) });
    }
}
