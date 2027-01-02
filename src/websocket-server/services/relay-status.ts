// Knows whether Cloudflare's relay can be used, and tells everyone when that changes, since no match can start
// without it. A single failure is checked again first, so a short hiccup stays quiet.
import WebSocket from 'ws';

import { RELAY_CHECK_MS } from '../config';
import { connectedUsers } from '../state';

const { createRelayLogin } = require('../../shared/relay-login');

const CONFIRM_MS = Math.min(5_000, RELAY_CHECK_MS / 10);
/** Not a player. Nothing uses these logins. */
const CHECK_NAME = 'status-check';
const CHECK_LOGIN_SECONDS = 60;

type RelayLogin = { username: string; credential: string };

let problem: string | null = null;
let lastResultAt = 0;
let confirmTimer: NodeJS.Timeout | undefined;

export const relayErrorCode = (error: any): string => error?.code ?? 'relay-unavailable';

function sendStatus(ws: WebSocket) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'relay-status', reason: problem }));
}

function setProblem(next: string | null) {
    clearTimeout(confirmTimer);
    confirmTimer = undefined;
    if (next === problem) return;
    problem = next;
    console.warn(next ? `Matches can't start: ${next}` : 'Matches can start again');
    connectedUsers.forEach(({ ws }) => sendStatus(ws));
}

async function checkRelay() {
    try {
        await createRelayLogin(CHECK_LOGIN_SECONDS, CHECK_NAME);
        lastResultAt = Date.now();
        setProblem(null);
    } catch (error) {
        lastResultAt = Date.now();
        setProblem(relayErrorCode(error));
    }
}

/** Every login a player needs comes from here, so problems are noticed as soon as they matter. */
export async function getRelayLogin(ttlSeconds: number, uid: string): Promise<RelayLogin> {
    try {
        const login = await createRelayLogin(ttlSeconds, uid);
        lastResultAt = Date.now();
        setProblem(null);
        return login;
    } catch (error) {
        // That only concerns this player.
        if (relayErrorCode(error) !== 'relay-player-limit' && !problem) {
            confirmTimer ??= setTimeout(() => void checkRelay(), CONFIRM_MS);
        }
        throw error;
    }
}

export function sendRelayProblem(ws: WebSocket) {
    if (problem) sendStatus(ws);
}

export function watchRelay() {
    setInterval(() => {
        if (connectedUsers.size && Date.now() - lastResultAt >= RELAY_CHECK_MS * 0.9) void checkRelay();
    }, RELAY_CHECK_MS);
}
