// Tells everyone how many players are searching for a ranked match, per game and across all lobbies.
import WebSocket, { WebSocketServer } from 'ws';

import { connectedUsers, rankQueue } from '../state';
import { joinedClients } from './lobby';

const CHECK_MS = 1000;
/** The name comes from the player's app, and everyone gets to see it. */
const GAME_NAME = /^[a-z0-9_]{1,32}$/;

function payload(): string {
    const counts = new Map<string, number>();
    for (const { uid, gameName } of rankQueue.values()) {
        if (connectedUsers.has(uid) && GAME_NAME.test(gameName)) counts.set(gameName, (counts.get(gameName) ?? 0) + 1);
    }
    const sorted = [...counts].sort(([a], [b]) => a.localeCompare(b));
    return JSON.stringify({ type: 'rank-queue-counts', counts: Object.fromEntries(sorted) });
}

export const sendRankCounts = (ws: WebSocket) => ws.send(payload());

export function watchRankCounts(wss: WebSocketServer) {
    let last = payload();
    setInterval(() => {
        const next = payload();
        if (next === last) return;
        last = next;
        for (const client of joinedClients(wss)) if (client.readyState === WebSocket.OPEN) client.send(next);
    }, CHECK_MS).unref();
}
