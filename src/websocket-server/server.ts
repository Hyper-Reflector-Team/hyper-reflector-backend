import http from 'http';
import { WebSocketServer } from 'ws';
import {
    HEARTBEAT_INTERVAL_MS,
    HEARTBEAT_TERMINATE_AFTER_MS,
    MAX_MESSAGE_BYTES,
    SIGNAL_PORT,
} from './config';
import { admitConnection, admitMessage, closeRateLimited } from './services/ip-limits';
import { extractClientIp } from './services/ping';
import { addressKey } from './services/rate-limit';
import { watchRankQueue } from './services/rank-queue';
import { watchRelay } from './services/relay-status';
import { refreshProfile } from './services/profile';
import { onStreamChange } from './services/streams';
import { announceRatings, announceTournamentChange, broadcastMatchListSnapshot, endGuestSession, forgetPlayer, handleMessage, watchRights } from './message-handler';
import { connectedUsers } from './state';
import { AugmentedWebSocket, MessageContext, SignalMessage } from './types';

const serverInfo = require('../../keys/server.ts');
const { hasServerSecret, requireServerSecret } = require('../shared/server-secret');

requireServerSecret(serverInfo);

const REFUSED_CLOSE_GRACE_MS = 2_000;

const server = http.createServer();
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });

function readRequestBody(req: http.IncomingMessage): Promise<string> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        req.on('error', reject);
    });
}

const internalEvents: Record<string, (body: any) => void> = {
    '/internal/profile-changed': ({ uid }) => void refreshProfile(uid),
    '/internal/ratings-changed': announceRatings,
    '/internal/tournament-changed': ({ tournamentId }) => announceTournamentChange(tournamentId),
};

async function handleInternalEvent(event: (body: any) => void, req: http.IncomingMessage, res: http.ServerResponse) {
    if (!hasServerSecret(req, serverInfo)) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
    }

    try {
        event(JSON.parse(await readRequestBody(req)));
        res.end('ok');
    } catch (error) {
        console.error('Failed to process an internal event', req.url, error);
        res.statusCode = 400;
        res.end('Invalid payload');
    }
}

server.on('request', (req, res) => {
    const event = req.method === 'POST' && internalEvents[req.url ?? ''];
    if (event) {
        void handleInternalEvent(event, req, res);
        return;
    }

    res.statusCode = 404;
    res.end('Not found');
});

server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
        const augmented = ws as AugmentedWebSocket;
        augmented.isAlive = true;

        wss.emit('connection', augmented, req);
    });
});

wss.on('connection', (ws, req) => {
    const augmented = ws as AugmentedWebSocket;
    augmented.isAlive = true;

    const ctx: MessageContext = {
        ws: augmented,
        req,
        wss,
        logger: console,
    };

    ws.on('error', (error) => {
        console.warn('Websocket connection error', augmented.uid ?? 'not joined', error.message);
    });

    if (!admitConnection(augmented, addressKey(extractClientIp(req)))) {
        closeRateLimited(augmented);
        // Whoever ignores the close would otherwise keep the connection for another 30 seconds.
        setTimeout(() => ws.terminate(), REFUSED_CLOSE_GRACE_MS).unref();
        return;
    }

    ws.on('pong', () => {
        augmented.isAlive = true;
        if (augmented.uid) {
            const entry = connectedUsers.get(augmented.uid);
            if (entry) {
                entry.lastHeartbeat = Date.now();
                connectedUsers.set(augmented.uid, entry);
            }
        }
    });

    const handle = async (payload: SignalMessage) => {
        try {
            await handleMessage(ctx, payload);
        } catch (error) {
            console.error('Failed to handle message', error);
            ws.send(JSON.stringify({ type: 'error', message: 'Internal server error' }));
        }
    };

    // Clients send lobby messages straight after joining, so those wait for the login check to finish
    let joining = Promise.resolve();

    ws.on('message', async (raw) => {
        if (augmented.isBanned || !admitMessage(augmented)) return;
        let payload: SignalMessage;

        try {
            payload = JSON.parse(raw.toString());
        } catch (error) {
            console.error('Invalid payload received', error);
            ws.send(JSON.stringify({ type: 'error', message: 'Invalid JSON payload' }));
            return;
        }

        if (payload?.type === 'join') {
            joining = joining.then(() => handle(payload));
            return;
        }
        await joining;
        if (!augmented.isBanned) await handle(payload);
    });

    ws.on('close', () => {
        endGuestSession(augmented, wss, 'connection-closed');
        if (!augmented.uid) return;

        const stored = connectedUsers.get(augmented.uid);
        if (stored && stored.ws !== augmented) return;

        forgetPlayer(augmented.uid, wss);
    });
});

watchRights(wss);
watchRelay();
watchRankQueue(wss);

const STREAM_CHANGE_DELAY_MS = 500;
let streamChange: NodeJS.Timeout | undefined;
onStreamChange(() => {
    streamChange ??= setTimeout(() => {
        streamChange = undefined;
        broadcastMatchListSnapshot(wss);
    }, STREAM_CHANGE_DELAY_MS);
});

const heartbeatTicker = setInterval(() => {
    const now = Date.now();

    wss.clients.forEach((client) => {
        const ws = client as AugmentedWebSocket;

        if (ws.readyState !== ws.OPEN) {
            return;
        }

        if (!ws.isAlive) {
            ws.terminate();
            return;
        }

        ws.isAlive = false;

        try {
            ws.ping();
        } catch (err) {
            console.warn('Failed to send ping; terminating socket', err);
            ws.terminate();
            return;
        }

        if (!ws.uid) return;

        const entry = connectedUsers.get(ws.uid);
        if (!entry) return;

        const elapsed = now - entry.lastHeartbeat;
        const gracePeriodMs = HEARTBEAT_INTERVAL_MS * 2;
        const terminateThreshold = Math.max(HEARTBEAT_TERMINATE_AFTER_MS, HEARTBEAT_INTERVAL_MS + gracePeriodMs);

        if (elapsed > terminateThreshold) {
            console.warn(
                `Terminating stale connection ${ws.uid}; idle for ${elapsed}ms (threshold ${terminateThreshold}ms)`
            );
            ws.terminate();
        }
    });
}, HEARTBEAT_INTERVAL_MS);

wss.on('close', () => {
    clearInterval(heartbeatTicker);
});

server.listen(SIGNAL_PORT, () => {
    console.log(`vNew websocket server listening on port ${SIGNAL_PORT}`);
});

export default wss;
