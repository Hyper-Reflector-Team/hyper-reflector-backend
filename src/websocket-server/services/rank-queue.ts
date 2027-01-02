// Tells everyone who is searching for a ranked match, across all lobbies.
import WebSocket, { WebSocketServer } from 'ws';

import { connectedUsers, rankQueue } from '../state';
import { joinedClients, toPublicUser } from './lobby';

const CHECK_MS = 1000;
/** The name comes from the player's app, and everyone gets to see it. */
const GAME_NAME = /^[a-z0-9_]{1,32}$/;

const searching = () => [...rankQueue.values()].filter(({ uid, gameName }) => connectedUsers.has(uid) && GAME_NAME.test(gameName));

function payload(): string {
    const players = searching().map(({ uid, gameName }) => {
        // Their lobby can be a private one.
        const { lobbyId, lastKnownPings, ...user } = toPublicUser(connectedUsers.get(uid)!);
        return { ...user, isRankQueued: true, gameName };
    });
    return JSON.stringify({ type: 'rank-queue', players });
}

export const sendRankQueue = (ws: WebSocket) => ws.send(payload());

export function watchRankQueue(wss: WebSocketServer) {
    const describe = () => searching().map(({ uid, gameName, elo }) => `${uid} ${gameName} ${elo}`).join('\n');
    let last = describe();
    setInterval(() => {
        const next = describe();
        if (next === last) return;
        last = next;
        const message = payload();
        for (const client of joinedClients(wss)) if (client.readyState === WebSocket.OPEN) client.send(message);
    }, CHECK_MS).unref();
}
