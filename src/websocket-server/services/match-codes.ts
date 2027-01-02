import { randomInt } from 'crypto';
import WebSocket from 'ws';

import { MATCH_CODE_TTL_MS } from '../config';
import { MessageContext, SignalMessage } from '../types';
import { ensureGuest, getPlayer, isGuest } from './guests';
import { extractClientIp } from './ping';
import { addressBlockedUntil } from './bans';
import { limitFactor } from './priority';
import { addressKey, createRateLimiter } from './rate-limit';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 8;
const MAX_GUEST_CODES = 500;
const LIMIT_WINDOW_MS = 10 * 60_000;
// Game names end up in the other player's emulator arguments.
const GAME_NAME = /^[a-z0-9_]{1,32}$/;

type MatchCode = { code: string; hostUid: string; gameName: string; isDirect: boolean; expiry: NodeJS.Timeout };
type CodeMessage = Extract<SignalMessage, { type: 'code-create' | 'code-join' | 'code-cancel' }>;
type StartMatch = (hostUid: string, joinerUid: string, gameName: string, isDirect: boolean) => void;

const codes = new Map<string, MatchCode>();
const USER_KEY = 'user:';
const factorFor = (key: string) => (key.startsWith(USER_KEY) ? limitFactor(key.slice(USER_KEY.length)) : 1);
const createLimiter = createRateLimiter(5, LIMIT_WINDOW_MS, factorFor);
const wrongCodeLimiter = createRateLimiter(10, LIMIT_WINDOW_MS, factorFor);

const reply = (ws: WebSocket, payload: unknown) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
};
const refuse = (ctx: MessageContext, reason: string) => reply(ctx.ws, { type: 'code-error', reason });

function generateCode(): string {
    const code = Array.from({ length: CODE_LENGTH }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
    return codes.has(code) ? generateCode() : code;
}

function removeCode(entry: MatchCode) {
    clearTimeout(entry.expiry);
    codes.delete(entry.code);
}

export function cancelCodesFor(uid: string) {
    for (const entry of codes.values()) {
        if (entry.hostUid === uid) removeCode(entry);
    }
}

function resolvePlayer(ctx: MessageContext, address: string) {
    const player = ctx.ws.uid ? getPlayer(ctx.ws.uid) : ensureGuest(ctx.ws, address);
    if (!player) {
        refuse(ctx, 'busy');
        return null;
    }
    if (player.ws !== ctx.ws) return null;
    if (player.currentMatchId) {
        refuse(ctx, 'in-match');
        return null;
    }
    return player;
}

function createCode(ctx: MessageContext, { gameName, direct }: { gameName: unknown; direct?: unknown }, address: string, limitKey: string) {
    if (typeof gameName !== 'string' || !GAME_NAME.test(gameName)) return refuse(ctx, 'invalid-game');
    if (createLimiter.isBlocked(limitKey)) return refuse(ctx, 'rate-limited');

    const player = resolvePlayer(ctx, address);
    if (!player) return;
    cancelCodesFor(player.uid);
    if (isGuest(player.uid) && [...codes.values()].filter((entry) => isGuest(entry.hostUid)).length >= MAX_GUEST_CODES) {
        return refuse(ctx, 'busy');
    }
    createLimiter.hit(limitKey);

    const code = generateCode();
    const expiry = setTimeout(() => {
        codes.delete(code);
        reply(ctx.ws, { type: 'code-expired' });
    }, MATCH_CODE_TTL_MS);
    expiry.unref();
    codes.set(code, { code, hostUid: player.uid, gameName, isDirect: direct === true, expiry });
    reply(ctx.ws, { type: 'code-created', code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresInMs: MATCH_CODE_TTL_MS });
}

function joinCode(
    ctx: MessageContext,
    { code: input, direct }: { code: unknown; direct?: unknown },
    address: string,
    limitKey: string,
    startMatch: StartMatch
) {
    if (wrongCodeLimiter.isBlocked(limitKey)) return refuse(ctx, 'rate-limited');

    const entry = typeof input === 'string' ? codes.get(input.toUpperCase().replace(/[^A-Z0-9]/g, '')) : undefined;
    if (!entry) {
        wrongCodeLimiter.hit(limitKey);
        return refuse(ctx, 'invalid-code');
    }
    if (entry.hostUid === (ctx.ws.uid ?? ctx.ws.guestUid)) return refuse(ctx, 'own-code');

    const player = resolvePlayer(ctx, address);
    if (!player) return;
    removeCode(entry);
    const host = getPlayer(entry.hostUid);
    if (!host || host.currentMatchId || host.ws.readyState !== WebSocket.OPEN) return refuse(ctx, 'invalid-code');

    cancelCodesFor(player.uid);
    // A direct connection shows both addresses, so both have to choose it.
    startMatch(host.uid, player.uid, entry.gameName, entry.isDirect && direct === true);
}

export const isCodeMessage = (message: SignalMessage): message is CodeMessage =>
    message.type === 'code-create' || message.type === 'code-join' || message.type === 'code-cancel';

export function handleCodeMessage(ctx: MessageContext, message: CodeMessage, startMatch: StartMatch) {
    const address = addressKey(extractClientIp(ctx.req));
    const limitKey = ctx.ws.uid ? `${USER_KEY}${ctx.ws.uid}` : `address:${address}`;

    if (!ctx.ws.uid && message.type !== 'code-cancel' && addressBlockedUntil(address)) return refuse(ctx, 'blocked');
    if (message.type === 'code-create') return createCode(ctx, message, address, limitKey);
    if (message.type === 'code-join') return joinCode(ctx, message, address, limitKey, startMatch);
    const uid = ctx.ws.uid ?? ctx.ws.guestUid;
    if (uid) cancelCodesFor(uid);
}
