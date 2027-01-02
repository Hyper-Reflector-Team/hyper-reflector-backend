import axios from 'axios';
import dgram from 'dgram';
import { randomUUID } from 'crypto';
import WebSocket, { WebSocketServer } from 'ws';

import { connectedUsers, lobbyMeta, lobbies, userLobby, activeMatches, userSubscriptions, rankQueue, tournamentSubscriptions } from './state';
import { AugmentedWebSocket, ChallengeMessage, ConnectedUser, MessageContext, SignalMessage, SocketUser } from './types';
import {
    broadcastKillPeer,
    broadcastLobbyCounts,
    broadcastUserList,
    broadcastUserListForUser,
    broadcastUserMessage,
    canEnterLobby,
    cancelLobbyTimeout,
    ensureLobby,
    joinedClients,
    removeUserFromAllLobbies,
    removeUserFromLobby,
    restoreLobbyPassword,
    subscribeUserToLobby,
    syncUserToLobby,
    toPublicUser,
} from './services/lobby';
import { API_URL, DEFAULT_LOBBY_ID, GUEST_TICKET_TTL_MS, JOIN_REFUSED_CLOSE_CODE, RECORD_MATCHES } from './config';
import { populateGeoForUser } from './services/ping';
import { updateConnection } from './services/connection';
import { handleRelayPingMessage, measuredPing } from './services/relay-pings';
import { beginAddressSwap, createMatchLogins, endAddressSwap, RelayLogins, renewMatchLogin, setMatchAddress } from './services/match-relay';
import { sendRankQueue } from './services/rank-queue';
import { sendRelayProblem } from './services/relay-status';
import { estimatePing } from './services/ping-estimate';
import { verifyLogin } from './services/auth';
import { takeChatTurn } from './services/chat-cooldown';
import { closeRateLimited, failedLogins, lobbyChat, newLobbies } from './services/ip-limits';
import { fetchProfile, onRightsChange, PLACEHOLDER_PROFILE, retryProfile, sendRights } from './services/profile';
import { addressBlockedUntil, closeBanned, rememberAddress, updateAddressBlock } from './services/bans';
import { findMessage, forgetMessage, logDeletedMessage, rememberMessage } from './services/deleted-messages';
import { getPlayer, Guest, isGuest, removeGuest, setPlayerMatch } from './services/guests';
import { cancelCodesFor, handleCodeMessage, isCodeMessage } from './services/match-codes';
import { endStream, forgetStreamUser, handleStreamMessage, isStreamMessage, streamInfo } from './services/streams';
import {
    acceptChallenge,
    clearChallengesBetween,
    clearChallengesFor,
    consumeAcceptedChallenge,
    onChallengeOver,
    recordChallenge,
} from './services/challenges';

const serverInfo = require('../../keys/server.ts');
const { createMatchTicket, requireMatchSecret } = require('../shared/match-ticket');
const { startRecording } = require('../shared/replay-appliance');
const { isOwner, isStaff } = require('../shared/roles');
const { isActive } = require('../shared/punishment');

const MATCH_SECRET = requireMatchSecret(serverInfo);
const HOLEPUNCH_PORT = Number(serverInfo.PUNCH_PORT ?? 33334);
const HOLEPUNCH_HOST = serverInfo.COTURN_IP ?? '127.0.0.1';
const holePunchSocket = dgram.createSocket('udp4');
holePunchSocket.unref();
// Spectate relay (src/util-servers/spectate-relay/main.go) — separate service, separate ports.
// This server never talks to it directly; it only hands out its address so a spectator's
// client can connect on its own (mirrors how match-start hands out HOLEPUNCH_HOST/PORT).
const SPECTATE_RELAY_HOST = serverInfo.SPECTATE_RELAY_HOST ?? HOLEPUNCH_HOST;
const SPECTATE_RELAY_UDP_PORT = Number(serverInfo.SPECTATE_RELAY_UDP_PORT ?? 33335);
const SPECTATE_RELAY_TCP_PORT = Number(serverInfo.SPECTATE_RELAY_TCP_PORT ?? 33336);
const DEFAULT_RPS_ELO = 1200;
const RPS_INVITE_WINDOW_MS = 30_000;
const RPS_CHOICE_WINDOW_MS = 10_000;
const RPS_COOLDOWN_MS = 60_000;
type MiniGameChoice = 'rock' | 'paper' | 'scissors';

type MiniGameSession = {
    id: string;
    challengerId: string;
    opponentId: string;
    createdAt: number;
    expiresAt: number;
    gameType: 'rps';
    phase: 'invite' | 'active';
    choices: Record<string, MiniGameChoice>;
    timeout?: NodeJS.Timeout;
};

const miniGameSessions = new Map<string, MiniGameSession>();
const miniGamePairIndex = new Map<string, string>();
const rpsChallengeCooldowns = new Map<string, number>();

type PendingRankMatch = {
    matchId: string;
    uidA: string;
    uidB: string;
    gameName: string;
    accepted: Set<string>;
    isStarting?: boolean;
    timeout: NodeJS.Timeout;
};
const pendingRankMatches = new Map<string, PendingRankMatch>();

const ACTIVE_MATCH_TTL_MS = 4 * 60 * 60_000;
setInterval(() => {
    const now = Date.now();
    for (const [matchId, match] of activeMatches.entries()) {
        if (now - match.startedAt > ACTIVE_MATCH_TTL_MS) {
            activeMatches.delete(matchId);
            endAddressSwap(matchId);
            match.players.forEach(p => setPlayerMatch(p.uid, undefined));
        }
    }
}, 60_000).unref();

const getPairKey = (a: string, b: string) => [a, b].sort().join('::');
const getDirectionalKey = (challengerId: string, opponentId: string) => `${challengerId}->${opponentId}`;

function getUserRpsElo(uid: string) {
    const entry = connectedUsers.get(uid);
    return typeof entry?.rpsElo === 'number' ? entry.rpsElo : DEFAULT_RPS_ELO;
}

function sanitizeUsers() {
    return [...connectedUsers.values()].map(toPublicUser);
}

function sendToUser(uid: string, payload: unknown) {
    const target = connectedUsers.get(uid);
    if (!target?.ws || target.ws.readyState !== WebSocket.OPEN) return;
    target.ws.send(JSON.stringify(payload));
}

onChallengeOver((uid, otherUid, reason) => sendToUser(uid, { type: 'challenge-over', with: otherUid, reason }));

// Tournament viewer relay — pure pub/sub, no tournament data touches this file.
// Actual tournament state lives in Firestore, written only via the Express
// /tournament/* routes. Express reports each change here, and everyone who has
// that tournament open is told to load it again.
function handleTournamentSubscribe(uid: string, message: Extract<SignalMessage, { type: 'tournament-subscribe' }>) {
    if (!message.tournamentId) return;
    let subs = tournamentSubscriptions.get(message.tournamentId);
    if (!subs) {
        subs = new Set<string>();
        tournamentSubscriptions.set(message.tournamentId, subs);
    }
    subs.add(uid);
}

function handleTournamentUnsubscribe(uid: string, message: Extract<SignalMessage, { type: 'tournament-unsubscribe' }>) {
    if (!message.tournamentId) return;
    const subs = tournamentSubscriptions.get(message.tournamentId);
    if (!subs) return;
    subs.delete(uid);
    if (subs.size === 0) tournamentSubscriptions.delete(message.tournamentId);
}

export function announceTournamentChange(tournamentId: string) {
    for (const uid of tournamentSubscriptions.get(tournamentId) ?? []) {
        sendToUser(uid, { type: 'tournament-changed', tournamentId });
    }
}

type RatingChange = { uid: string; before: number; after: number; won: boolean; opponentName: string | null };

export function announceRatings({ matchId, game, players }: { matchId: string; game: number; players: RatingChange[] }) {
    for (const { uid, ...change } of players) sendToUser(uid, { type: 'rating-changed', matchId, game, ...change });
}

type SerializedMatch = {
    id: string;
    lobbyId: string;
    startedAt: number;
    gameName?: string | null;
    players: Array<{
        uid: string;
        userName?: string;
        userProfilePic?: string;
        countryCode?: string;
        userTitle?: ConnectedUser['userTitle'];
        accountElo?: number;
        playerSlot: 0 | 1;
    }>;
    stream: { viewers: number } | null;
};

function buildMatchListPayload(): { type: 'match-list'; matches: SerializedMatch[] } {
    const listed = [...activeMatches.values()].filter((match) => !match.players.some((player) => isGuest(player.uid)));
    const matches = listed.map((match) => ({
        ...match,
        stream: streamInfo(match.id),
        players: match.players.map((player) => {
            const source = connectedUsers.get(player.uid);
            return {
                uid: player.uid,
                playerSlot: player.playerSlot,
                userName: source?.userName ?? player.userName,
                userProfilePic: source?.userProfilePic ?? player.userProfilePic,
                countryCode: source?.countryCode ?? player.countryCode,
                userTitle: source?.userTitle ?? player.userTitle,
                accountElo:
                    typeof source?.accountElo === 'number' ? source.accountElo : player.accountElo,
            };
        }),
    }));

    return {
        type: 'match-list',
        matches,
    };
}

function sendMatchListSnapshot(ws: WebSocket | undefined) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(buildMatchListPayload()));
}

export function broadcastMatchListSnapshot(wss: WebSocketServer) {
    const payload = JSON.stringify(buildMatchListPayload());
    joinedClients(wss).forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(payload);
        }
    });
}

function buildMatchPlayerEntry(player: ConnectedUser | Guest, playerSlot: 0 | 1) {
    const user = player as ConnectedUser;
    return {
        uid: user.uid,
        playerSlot,
        userName: user.userName,
        userProfilePic: user.userProfilePic,
        countryCode: user.countryCode,
        userTitle: user.userTitle,
        accountElo: typeof user.accountElo === 'number' ? user.accountElo : undefined,
    };
}

type TicketOptions = { ranked?: boolean; ttlMs?: number; replay?: Recording };

function issueTicket(matchId: string, uid: string, peerUid: string, slot: 0 | 1, options: TicketOptions = {}): string {
    const { ranked = false, ttlMs, replay } = options;
    const claims = { matchId, uid, peerUid, slot, ranked, replayId: replay?.sessionId };
    return createMatchTicket(claims, MATCH_SECRET, undefined, ttlMs);
}

type Recording = { port: number; sessionId: number } | null;

/** Takes the players in slot order. Resolves to null when the match won't be recorded. */
async function recordMatch(gameName: string | null | undefined, uids: string[]): Promise<Recording> {
    if (!RECORD_MATCHES || uids.some(isGuest)) return null;
    return startRecording(gameName, uids.map((uid) => connectedUsers.get(uid)?.userName));
}

function notifyHolePunchKill(ticket: string) {
    const payload = Buffer.from(JSON.stringify({ ticket, kill: true }));

    holePunchSocket.send(payload, HOLEPUNCH_PORT, HOLEPUNCH_HOST, (err) => {
        if (err) {
            console.error('Failed to notify hole punching server about match close', err);
        }
    });
}

const MAX_CLIENT_PINGS = 500;
const CLIENT_STATE_KEYS = ['isRankQueued', 'isAfk'];

/** The few things only the app knows. Everything else about a player comes from their saved profile. */
function clientFields(user: SocketUser | undefined): Partial<ConnectedUser> {
    const pings = Array.isArray(user?.lastKnownPings) ? user.lastKnownPings : [];
    return {
        stability: user?.stability === true,
        mutedUsers: Array.isArray(user?.mutedUsers) ? user.mutedUsers.filter((muted) => typeof muted === 'string') : [],
        lastKnownPings: pings
            .filter((entry) => typeof entry?.id === 'string' && ['number', 'string'].includes(typeof entry.ping))
            .slice(0, MAX_CLIENT_PINGS)
            .map(({ id, ping }) => ({ id, ping })),
    };
}

/** Ends everything that belongs to a single connection: ranked queue, challenges and any active match. */
export function endPlayerSession(uid: string, wss: WebSocketServer, reason: string) {
    leaveRankedQueue(uid);
    clearChallengesFor(uid);
    cancelCodesFor(uid);
    forceCloseMatchForUser(uid, wss, reason);
    forgetStreamUser(uid);
}

/** Everything that has to happen when a player is gone. */
export function forgetPlayer(uid: string, wss: WebSocketServer) {
    endPlayerSession(uid, wss, 'connection-closed');
    connectedUsers.delete(uid);
    userLobby.delete(uid);
    removeUserFromAllLobbies(uid, wss);
    broadcastLobbyCounts(wss);
}

/** Puts role, mute and ban changes into effect for players who are already online. */
export function watchRights(wss: WebSocketServer) {
    onRightsChange((uid, ban) => {
        const user = connectedUsers.get(uid);
        if (!user) return;
        updateAddressBlock(uid, ban);
        if (!isActive(ban)) return sendRights(user);
        forgetPlayer(uid, wss);
        user.ws.uid = undefined;
        closeBanned(user.ws, ban!);
    });
}

export function endGuestSession(ws: AugmentedWebSocket, wss: WebSocketServer, reason: string) {
    if (!ws.guestUid) return;
    cancelCodesFor(ws.guestUid);
    forceCloseMatchForUser(ws.guestUid, wss, reason);
    removeGuest(ws);
}

export async function handleMessage(ctx: MessageContext, message: SignalMessage) {
    if (message.type === 'join') {
        await handleJoin(ctx, message);
        return;
    }

    if (isCodeMessage(message)) {
        let starting: Promise<void> | undefined;
        handleCodeMessage(ctx, message, (hostUid, joinerUid, gameName, isDirect) => {
            starting = startCodeMatch(hostUid, joinerUid, gameName, isDirect, ctx.wss);
        });
        await starting;
        return;
    }
    if (ctx.ws.guestUid && message.type === 'matchEnd') {
        forceCloseMatchForUser(ctx.ws.guestUid, ctx.wss, 'match-end-event');
        return;
    }

    const uid = ctx.ws.uid;
    if (!uid) return;

    if (isStreamMessage(message)) {
        await handleStreamMessage(uid, message);
        return;
    }

    switch (message.type) {
        case 'updateSocketState':
            await handleUpdateSocketState(ctx, message.data);
            break;
        case 'createLobby':
            await handleCreateLobby(ctx, message);
            break;
        case 'changeLobby':
            await handleChangeLobby(ctx, message);
            break;
        case 'request-match':
            await handleRequestMatch(ctx, message);
            break;
        case 'spectate-request':
            handleSpectateRequest(ctx, message);
            break;
        case 'userDisconnect': {
            broadcastKillPeer(uid, ctx.wss);
            endPlayerSession(uid, ctx.wss, 'user-disconnected');
            for (const subs of tournamentSubscriptions.values()) {
                subs.delete(uid);
            }
            break;
        }
        case 'sendMessage':
            if (!isMuted(uid) && isWithinLimit(ctx, lobbyChat, 'chat')) {
                await handleSendMessage(uid, message.sender?.lobbyId, message.message, message.messageId);
            }
            break;
        case 'delete-message':
            handleDeleteMessage(uid, message);
            break;
        case 'matchEnd':
            forceCloseMatchForUser(uid, ctx.wss, 'match-end-event');
            break;
        case 'challenge':
        case 'challenge-accept':
        case 'challenge-decline':
            forwardChallenge(uid, message);
            break;
        case 'connection-quality':
            updateConnection(uid, message);
            break;
        case 'match-relay-address':
            setMatchAddress(uid, message.matchId, message.address);
            break;
        case 'match-relay-renew':
            await renewMatchLogin(uid, message.ticket);
            break;
        case 'relay-ping-login':
        case 'relay-ping-address':
        case 'relay-ping-results':
            await handleRelayPingMessage(uid, message);
            break;
        case 'mini-game-challenge':
            await handleMiniGameChallenge(uid, message);
            break;
        case 'mini-game-choice':
            await handleMiniGameChoice(uid, message);
            break;
        case 'mini-game-decline':
            await handleMiniGameDecline(uid, message);
            break;
        case 'mini-game-accept':
            await handleMiniGameAccept(ctx, message);
            break;
        case 'mini-game-side-lock':
            await handleMiniGameSideLock(ctx, message);
            break;
        case 'match-status':
            await handleMatchStatus(ctx, message);
            break;
        case 'subscribeLobby':
            await handleSubscribeLobby(ctx, message);
            break;
        case 'unsubscribeLobby':
            handleUnsubscribeLobby(ctx, message);
            break;
        case 'updateLobbyGame':
            handleUpdateLobbyGame(ctx, message);
            break;
        case 'rank-queue-accept':
            await handleRankQueueAccept(ctx, message);
            break;
        case 'rank-queue-decline':
            handleRankQueueDecline(ctx, message);
            break;
        case 'tournament-subscribe':
            handleTournamentSubscribe(uid, message);
            break;
        case 'tournament-unsubscribe':
            handleTournamentUnsubscribe(uid, message);
            break;
        default:
            ctx.logger.warn('Unhandled message type', message);
    }
}

async function handleJoin(ctx: MessageContext, message: Extract<SignalMessage, { type: 'join' }>) {
    const { idToken, lobbyId: preferredLobbyId, pass } = message;
    const address = ctx.ws.address!;
    if (failedLogins.isBlocked(address)) return closeRateLimited(ctx.ws);
    const { uid, isBadToken } = await verifyLogin(idToken);
    if (isBadToken) failedLogins.hit(address);
    if (ctx.ws.readyState !== WebSocket.OPEN) return;
    if (!uid || (ctx.ws.uid && ctx.ws.uid !== uid)) {
        ctx.ws.send(JSON.stringify({ type: 'join-refused' }));
        ctx.ws.close(JOIN_REFUSED_CLOSE_CODE, 'login required');
        return;
    }

    const loaded = await fetchProfile(uid);
    const profile = loaded?.profile;
    if (ctx.ws.readyState !== WebSocket.OPEN) return;
    if (loaded) updateAddressBlock(uid, loaded.ban, address);
    if (loaded?.ban) return closeBanned(ctx.ws, loaded.ban);
    const blockedUntil = profile?.isModerator || isOwner(uid) ? null : addressBlockedUntil(address);
    if (blockedUntil) return closeBanned(ctx.ws, { until: blockedUntil, isNetwork: true });
    rememberAddress(uid, address);

    endGuestSession(ctx.ws, ctx.wss, 'logged-in');
    ctx.ws.uid = uid;
    ctx.ws.isAlive = true;

    const now = Date.now();
    const replaced = connectedUsers.get(uid);
    if (replaced && replaced.ws !== ctx.ws) {
        endPlayerSession(uid, ctx.wss, 'session-replaced');
        removeUserFromAllLobbies(uid, ctx.wss);
    }
    const existing = connectedUsers.get(uid);

    // If this UID was in the ranked queue from a previous session, remove it so
    // the reconnecting client starts fresh and doesn't get matched silently.
    if (existing && rankQueue.has(uid)) {
        rankQueue.delete(uid);
    }

    const requestedLobbyId = preferredLobbyId ?? message.user?.lobbyId ?? DEFAULT_LOBBY_ID;
    const isAllowed = canEnterLobby(requestedLobbyId, pass);
    const lobbyId = isAllowed ? requestedLobbyId : DEFAULT_LOBBY_ID;

    const connectedUser: ConnectedUser = {
        ...PLACEHOLDER_PROFILE,
        ...existing,
        ...clientFields(message.user),
        ...profile,
        uid,
        lobbyId,
        ws: ctx.ws,
        joinedAt: existing?.joinedAt ?? now,
        lastHeartbeat: now,
        isRankQueued: false,
    };

    connectedUsers.set(uid, connectedUser);
    sendRights(connectedUser);
    sendRelayProblem(ctx.ws);
    sendRankQueue(ctx.ws);
    if (!profile) retryProfile(uid);

    if (!isAllowed) {
        ctx.ws.send(JSON.stringify({ type: 'error', message: 'Invalid password for lobby' }));
        ctx.ws.send(JSON.stringify({ type: 'lobby-closed', lobbyId: requestedLobbyId }));
    }

    restoreLobbyPassword(lobbyId, pass, uid);
    cancelLobbyTimeout(lobbyId);
    ensureLobby(lobbyId);

    syncUserToLobby(uid, lobbyId);
    broadcastUserList(lobbyId);
    broadcastLobbyCounts(ctx.wss);

    ctx.ws.send(
        JSON.stringify({
            type: 'connected-users',
            users: sanitizeUsers(),
        })
    );

    sendMatchListSnapshot(ctx.ws);
    populateGeoForUser(ctx, connectedUser).catch((error) => {
        ctx.logger.error('Failed to look up user location:', error);
    });
}

async function handleUpdateSocketState(
    ctx: MessageContext,
    data: Extract<SignalMessage, { type: 'updateSocketState' }>['data']
) {
    if (!ctx.ws.uid || data.uid !== ctx.ws.uid) {
        ctx.logger.warn(`Rejected updateSocketState for UID ${data.uid}: does not match authenticated socket`);
        return;
    }

    if (!CLIENT_STATE_KEYS.includes(data.stateToUpdate?.key)) {
        ctx.logger.warn(`Rejected updateSocketState from ${data.uid}: unknown key ${data.stateToUpdate?.key}`);
        return;
    }

    const userToUpdate = connectedUsers.get(data.uid);
    if (!userToUpdate) {
        ctx.logger.warn(`No user found for UID ${data.uid}`);
        return;
    }

    // Handle rank queue toggle
    if (data.stateToUpdate.key === 'isRankQueued') {
        const isQueue = data.stateToUpdate.value === true;
        if (isQueue && userToUpdate.currentMatchId) return;
        if (isQueue && !userToUpdate.profileLoaded) {
            sendToUser(data.uid, { type: 'rank-queue-cancelled', reason: 'profile-unavailable' });
            return;
        }
        if (isQueue) {
            rankQueue.set(data.uid, {
                uid: data.uid,
                elo: typeof userToUpdate.accountElo === 'number' ? userToUpdate.accountElo : 1200,
                countryCode: userToUpdate.countryCode ?? '',
                lastKnownPings: Array.isArray(userToUpdate.lastKnownPings) ? userToUpdate.lastKnownPings : [],
                lobbyId: data.lobbyId ?? userLobby.get(data.uid) ?? DEFAULT_LOBBY_ID,
                queuedAt: Date.now(),
                gameName: data.rankQueueGameName ?? 'sfiii3nr1',
            });
        } else {
            rankQueue.delete(data.uid);
        }
    }

    const updatedUser: ConnectedUser = {
        ...userToUpdate,
        [data.stateToUpdate.key]: data.stateToUpdate.value === true,
    };

    connectedUsers.set(data.uid, updatedUser);

    const primaryLobby = userLobby.get(data.uid);
    const allSubs = userSubscriptions.get(data.uid);
    const lobbiesToSync = new Set<string>([...(allSubs ?? [])]);
    if (primaryLobby) lobbiesToSync.add(primaryLobby);

    for (const lobbyId of lobbiesToSync) {
        const lobby = lobbies.get(lobbyId);
        if (lobby?.has(data.uid)) lobby.set(data.uid, { ...updatedUser });
    }

    if (lobbies.get(data.lobbyId)?.has(data.uid)) syncUserToLobby(data.uid, data.lobbyId);
    broadcastUserListForUser(data.uid);
    // Last, so that a match found right away isn't overwritten by the state above.
    if (rankQueue.has(data.uid)) tryRankMatch(ctx.wss);
}

/** Counts an action against the player's IP address, and tells them when they have to wait. */
function isWithinLimit({ ws }: MessageContext, limiter: typeof lobbyChat, action: 'chat' | 'new-lobby') {
    const address = ws.address!;
    if (limiter.isBlocked(address)) {
        ws.send(JSON.stringify({ type: 'rate-limited', action }));
        return false;
    }
    limiter.hit(address);
    return true;
}

async function handleCreateLobby(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'createLobby' }>
) {
    const { lobbyId, pass, gameName } = message;
    const uid = ctx.ws.uid;
    if (!uid || !connectedUsers.has(uid)) return;

    if (lobbies.has(lobbyId)) {
        ctx.ws.send(JSON.stringify({ type: 'error', message: 'Lobby already exists' }));
        return;
    }
    if (!isWithinLimit(ctx, newLobbies, 'new-lobby')) return;

    cancelLobbyTimeout(lobbyId);

    lobbyMeta.set(lobbyId, { pass, isPrivate: !!pass, ownerUid: uid, gameName: gameName || undefined });

    // Add as a new subscription — don't remove from existing lobbies
    subscribeUserToLobby(uid, lobbyId);

    broadcastUserList(lobbyId);
    // isSubscription: true so the client adds a tab rather than replacing all
    ctx.ws.send(JSON.stringify({ type: 'lobby-joined', lobbyId, isSubscription: true }));
    broadcastLobbyCounts(ctx.wss);
}

async function handleChangeLobby(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'changeLobby' }>
) {
    const { newLobbyId, pass } = message;
    const uid = ctx.ws.uid;
    const connectedUser = uid ? connectedUsers.get(uid) : undefined;
    if (!uid || !connectedUser) return;

    if (!canEnterLobby(newLobbyId, pass)) {
        ctx.ws.send(JSON.stringify({ type: 'error', message: 'Invalid password for lobby' }));
        return;
    }

    removeUserFromAllLobbies(uid, ctx.wss);
    cancelLobbyTimeout(newLobbyId);

    const lobby = ensureLobby(newLobbyId);
    const updatedUser: ConnectedUser = { ...connectedUser, lobbyId: newLobbyId };
    connectedUsers.set(uid, updatedUser);
    lobby.set(uid, { ...updatedUser });
    userLobby.set(uid, newLobbyId);

    broadcastUserList(newLobbyId);
    broadcastLobbyCounts(ctx.wss);

    // Confirm the lobby change so the client can update its active lobby state
    ctx.ws.send(JSON.stringify({ type: 'lobby-joined', lobbyId: newLobbyId, isSubscription: false }));
}

async function handleRequestMatch(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'request-match' }>
) {
    const { challengerId, opponentId, lobbyId, gameName, preferredSlot } = message;
    const requestedBy = ctx.ws.uid;

    if (!challengerId || !opponentId || (requestedBy !== challengerId && requestedBy !== opponentId)) {
        return;
    }

    if (!consumeAcceptedChallenge(challengerId, opponentId)) {
        ctx.ws.send(
            JSON.stringify({
                type: 'match-start-error',
                challengerId,
                opponentId,
                reason: 'The challenge was not accepted.',
            })
        );
        return;
    }

    const challengerSlot = preferredSlot === 1 ? 1 : 0;
    const opponentSlot = challengerSlot === 0 ? 1 : 0;
    const relay = await createMatchLogins([challengerId, opponentId]);
    if (relay.errors) {
        sendToUser(challengerId, { type: 'match-start-error', challengerId, opponentId, reason: relay.errors[0] });
        sendToUser(opponentId, { type: 'match-start-error', challengerId, opponentId, reason: relay.errors[1] });
        return;
    }
    // Players can leave while this waits, so they are only looked up afterwards.
    const replay = await recordMatch(gameName, challengerSlot === 0 ? [challengerId, opponentId] : [opponentId, challengerId]);

    const challenger = connectedUsers.get(challengerId);
    const opponent = connectedUsers.get(opponentId);

    if (challenger?.currentMatchId) {
        ctx.logger.warn(
            `Challenger ${challengerId} still had active match ${challenger.currentMatchId}; forcing cleanup`
        );
        forceCloseMatchForUser(challengerId, ctx.wss, 'stale-current-match');
    }
    if (opponent?.currentMatchId) {
        ctx.logger.warn(
            `Opponent ${opponentId} still had active match ${opponent.currentMatchId}; forcing cleanup`
        );
        forceCloseMatchForUser(opponentId, ctx.wss, 'stale-current-match');
    }

    const resolvedChallenger = connectedUsers.get(challengerId);
    const resolvedOpponent = connectedUsers.get(opponentId);

    // Dedup: bail if a match between this pair is already active
    const alreadyMatched = [...activeMatches.values()].some(
        m => m.players.some(p => p.uid === challengerId) && m.players.some(p => p.uid === opponentId)
    );
    if (alreadyMatched) return;

    if (!resolvedChallenger || !resolvedOpponent) {
        if (ctx.ws.readyState === WebSocket.OPEN) {
            ctx.ws.send(
                JSON.stringify({
                    type: 'match-start-error',
                    challengerId,
                    opponentId,
                    reason: 'Opponent is no longer online.',
                })
            );
        }
        return;
    }

    [challengerId, opponentId].forEach(cancelCodesFor);
    const matchId = randomUUID();
    const resolvedLobbyId =
        lobbyId ??
        userLobby.get(challengerId) ??
        userLobby.get(opponentId) ??
        DEFAULT_LOBBY_ID;
    const serverPort = Number(serverInfo.PUNCH_PORT ?? 0) || 33334;
    const basePayload = {
        type: 'match-start',
        matchId,
        lobbyId: resolvedLobbyId,
        gameName: gameName ?? null,
        serverHost: serverInfo.COTURN_IP,
        serverPort,
        requestedBy,
        replay,
    };

    beginAddressSwap(matchId, [challengerId, opponentId]);
    const sendMatchStart = (recipient: ConnectedUser, playerSlot: 0 | 1, opponentUid: string, login: RelayLogins[0]) => {
        if (!recipient.ws || recipient.ws.readyState !== WebSocket.OPEN) {
            return;
        }

        recipient.ws.send(
            JSON.stringify({
                ...basePayload,
                playerSlot,
                opponentUid,
                relay: login,
                ticket: issueTicket(matchId, recipient.uid, opponentUid, playerSlot, { replay }),
            })
        );
    };

    sendMatchStart(resolvedChallenger, challengerSlot, opponentId, relay.logins[0]);
    sendMatchStart(resolvedOpponent, opponentSlot, challengerId, relay.logins[1]);

    const now = Date.now();
    activeMatches.set(matchId, {
        id: matchId,
        lobbyId: resolvedLobbyId,
        startedAt: now,
        gameName: gameName ?? null,
        players: [
            buildMatchPlayerEntry(resolvedChallenger, challengerSlot),
            buildMatchPlayerEntry(resolvedOpponent, opponentSlot),
        ],
    });

    connectedUsers.set(challengerId, { ...resolvedChallenger, currentMatchId: matchId });
    connectedUsers.set(opponentId, { ...resolvedOpponent, currentMatchId: matchId });

    broadcastUserListForUser(challengerId);
    broadcastUserListForUser(opponentId);
    broadcastMatchListSnapshot(ctx.wss);
}

// Discovery + handoff only — this server never touches spectator traffic itself. It looks up
// the requested match, resolves its playerSlot-0 player as the publisher (see plan: publisher
// is always slot 0), and replies with enough info for the spectator's own client to connect to
// the relay directly. If anything doesn't resolve, reply with a reason so the UI can show why.
function handleSpectateRequest(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'spectate-request' }>
) {
    const { matchId } = message;
    if (!ctx.ws || ctx.ws.readyState !== WebSocket.OPEN) return;

    const reply = (payload: Record<string, unknown>) => {
        ctx.ws.send(JSON.stringify({ type: 'spectate-info', matchId, ...payload }));
    };

    if (!matchId) {
        reply({ ok: false, reason: 'missing matchId' });
        return;
    }

    const match = activeMatches.get(matchId);
    if (!match) {
        reply({ ok: false, reason: 'match not found' });
        return;
    }

    const publisher = match.players.find((p) => p.playerSlot === 0);
    if (!publisher) {
        reply({ ok: false, reason: 'match has no publisher yet' });
        return;
    }
    const opponent = match.players.find((p) => p.playerSlot === 1);

    reply({
        ok: true,
        publisherUid: publisher.uid,
        relayHost: SPECTATE_RELAY_HOST,
        relayUdpPort: SPECTATE_RELAY_UDP_PORT,
        relayTcpPort: SPECTATE_RELAY_TCP_PORT,
        // Display names for the overlay's "who's playing" text (see InitSpectatorConnection in
        // fbn_spectate.cpp) -- the spectate-relay itself never sees these, since it only ever
        // moves opaque confirmed-input bytes, not match metadata.
        player1Name: publisher.userName ?? '',
        player2Name: opponent?.userName ?? '',
    });
}

async function handleSendMessage(uid: string, viewedLobbyId: unknown, message: string, messageId?: string) {
    if (typeof message !== 'string') {
        return;
    }

    const connectedSender = connectedUsers.get(uid);
    if (!connectedSender) return;

    const trimmedMessage = message.trim();
    if (!trimmedMessage.length) return;

    // Prefer the lobby the client says they are actively viewing.
    // Validate that the sender is actually subscribed to it before trusting it.
    const requestedLobbyId = typeof viewedLobbyId === 'string' ? viewedLobbyId.trim() : '';
    const senderSubs = userSubscriptions.get(connectedSender.uid);
    const lobbyId =
        requestedLobbyId &&
        (
            senderSubs?.has(requestedLobbyId) ||
            userLobby.get(connectedSender.uid) === requestedLobbyId ||
            lobbies.get(requestedLobbyId)?.has(connectedSender.uid)
        )
            ? requestedLobbyId
            : userLobby.get(connectedSender.uid) ?? connectedSender.lobbyId ?? DEFAULT_LOBBY_ID;

    const isLobbyOwner = lobbyMeta.get(lobbyId)?.ownerUid === uid;
    if (!isLobbyOwner && !isStaff(connectedSender.role) && !takeChatTurn(uid, 'lobby', trimmedMessage)) {
        sendToUser(uid, { type: 'rate-limited', action: 'chat' });
        return;
    }

    // Stamp the resolved lobbyId onto the sender so the broadcast carries it
    const senderWithLobby: ConnectedUser = { ...connectedSender, lobbyId };
    const id = rememberMessage(lobbyId, messageId, {
        senderUid: uid,
        senderName: connectedSender.userName ?? uid,
        text: trimmedMessage,
    });
    broadcastUserMessage(lobbyId, trimmedMessage, senderWithLobby, id);
}

/** Muted players are reminded each time they try to say something. */
function isMuted(uid: string): boolean {
    const user = connectedUsers.get(uid);
    if (!user || !isActive(user.mute)) return false;
    sendToUser(uid, { type: 'muted', until: user.mute!.until, reason: user.mute!.reason });
    return true;
}

function handleDeleteMessage(uid: string, { lobbyId, messageId }: Extract<SignalMessage, { type: 'delete-message' }>) {
    const role = connectedUsers.get(uid)?.role;
    const message = isStaff(role) ? findMessage(lobbyId, messageId) : undefined;
    if (!message) return;
    const isByStaff = connectedUsers.get(message.senderUid)?.isModerator || isOwner(message.senderUid);
    if (role !== 'owner' && message.senderUid !== uid && isByStaff) return;
    forgetMessage(lobbyId, messageId);
    lobbies.get(lobbyId)?.forEach((_, member) => sendToUser(member, { type: 'message-deleted', lobbyId, messageId }));
    logDeletedMessage(uid, message);
}

function forwardChallenge(from: string, { type, to, lobbyId }: ChallengeMessage) {
    if (typeof to !== 'string' || to === from) return;
    if (connectedUsers.get(to)?.ws.readyState !== WebSocket.OPEN) {
        if (type !== 'challenge-decline') sendToUser(from, { type: 'challenge-over', with: to, reason: 'left' });
        return;
    }

    if (type === 'challenge') recordChallenge(from, to);
    if (type === 'challenge-accept' && !acceptChallenge(to, from)) {
        sendToUser(from, { type: 'challenge-over', with: to, reason: 'expired' });
        return;
    }
    if (type === 'challenge-decline') clearChallengesBetween(from, to);

    sendToUser(to, { type, from, lobbyId: typeof lobbyId === 'string' ? lobbyId : undefined });
}

const RPS_RULES: Record<MiniGameChoice, MiniGameChoice> = {
    rock: 'scissors',
    paper: 'rock',
    scissors: 'paper',
};

async function handleMiniGameChallenge(challengerId: string, message: Extract<SignalMessage, { type: 'mini-game-challenge' }>) {
    const { opponentId, gameType } = message;
    if (gameType !== 'rps') return;
    if (!opponentId || challengerId === opponentId) return;
    const challenger = connectedUsers.get(challengerId);
    const opponent = connectedUsers.get(opponentId);
    if (!challenger || !opponent) return;

    const now = Date.now();
    if (Array.isArray(opponent.mutedUsers) && opponent.mutedUsers.includes(challengerId)) {
        sendToUser(challengerId, {
            type: 'mini-game-challenge-denied',
            reason: 'muted',
            opponentId,
            challengerId,
        });
        return;
    }

    const pairKey = getPairKey(challengerId, opponentId);
    const activeSessionId = miniGamePairIndex.get(pairKey);
    if (activeSessionId && miniGameSessions.has(activeSessionId)) {
        sendToUser(challengerId, {
            type: 'mini-game-challenge-denied',
            reason: 'pending',
            opponentId,
            challengerId,
        });
        return;
    }

    const cooldownKey = getDirectionalKey(challengerId, opponentId);
    const lastChallengeAt = rpsChallengeCooldowns.get(cooldownKey);
    if (lastChallengeAt) {
        const elapsed = now - lastChallengeAt;
        if (elapsed < RPS_COOLDOWN_MS) {
            sendToUser(challengerId, {
                type: 'mini-game-challenge-denied',
                reason: 'cooldown',
                opponentId,
                retryInMs: RPS_COOLDOWN_MS - elapsed,
                challengerId,
            });
            return;
        }
    }

    const id = message.sessionId && !miniGameSessions.has(message.sessionId) ? message.sessionId : randomUUID();
    const expiresAt = now + RPS_INVITE_WINDOW_MS;
    const session: MiniGameSession = {
        id,
        challengerId,
        opponentId,
        createdAt: now,
        expiresAt,
        gameType: 'rps',
        phase: 'invite',
        choices: {},
    };
    session.timeout = setTimeout(() => {
        finalizeMiniGameSession(id, 'timeout');
    }, expiresAt - now + 100);
    miniGameSessions.set(id, session);
    miniGamePairIndex.set(pairKey, id);
    const payload = {
        type: 'mini-game-challenge',
        sessionId: id,
        challengerId,
        opponentId,
        gameType: 'rps',
        expiresAt,
        phase: 'invite',
    };
    sendToUser(challengerId, payload);
    sendToUser(opponentId, payload);
}

async function handleMiniGameChoice(uid: string, message: Extract<SignalMessage, { type: 'mini-game-choice' }>) {
    const session = miniGameSessions.get(message.sessionId);
    if (!session) return;
    if (![session.challengerId, session.opponentId].includes(uid)) return;
    if (session.phase !== 'active') {
        return;
    }
    if (Date.now() > session.expiresAt) {
        finalizeMiniGameSession(session.id, 'timeout');
        return;
    }
    session.choices[uid] = message.choice;
    if (session.choices[session.challengerId] && session.choices[session.opponentId]) {
        finalizeMiniGameSession(session.id, 'complete');
    }
}

async function handleMiniGameAccept(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'mini-game-accept' }>
) {
    const session = miniGameSessions.get(message.sessionId);
    if (!session) return;
    const requesterUid = ctx.ws.uid;
    if (!requesterUid || requesterUid !== session.opponentId) {
        return;
    }
    if (session.phase !== 'invite') {
        return;
    }
    if (Date.now() > session.expiresAt) {
        finalizeMiniGameSession(session.id, 'timeout');
        return;
    }
    session.phase = 'active';
    session.expiresAt = Date.now() + RPS_CHOICE_WINDOW_MS;
    if (session.timeout) {
        clearTimeout(session.timeout);
    }
    session.timeout = setTimeout(() => {
        finalizeMiniGameSession(session.id, 'timeout');
    }, RPS_CHOICE_WINDOW_MS + 100);
    const payload = {
        type: 'mini-game-challenge',
        sessionId: session.id,
        challengerId: session.challengerId,
        opponentId: session.opponentId,
        gameType: session.gameType,
        expiresAt: session.expiresAt,
        phase: session.phase,
    };
    sendToUser(session.challengerId, payload);
    sendToUser(session.opponentId, payload);
}

async function handleMiniGameDecline(uid: string, message: Extract<SignalMessage, { type: 'mini-game-decline' }>) {
    const session = miniGameSessions.get(message.sessionId);
    if (!session) return;
    if (![session.challengerId, session.opponentId].includes(uid)) return;
    finalizeMiniGameSession(session.id, 'declined', uid);
}

function evaluateRpsChoices(
    challengerChoice?: MiniGameChoice,
    opponentChoice?: MiniGameChoice
): { winnerUid?: string; loserUid?: string; outcome: 'win' | 'draw' | 'forfeit' } {
    if (!challengerChoice && !opponentChoice) {
        return { outcome: 'draw' };
    }
    if (challengerChoice && !opponentChoice) {
        return { winnerUid: 'challenger', loserUid: 'opponent', outcome: 'forfeit' };
    }
    if (!challengerChoice && opponentChoice) {
        return { winnerUid: 'opponent', loserUid: 'challenger', outcome: 'forfeit' };
    }
    if (!challengerChoice || !opponentChoice) {
        return { outcome: 'draw' };
    }
    if (challengerChoice === opponentChoice) {
        return { outcome: 'draw' };
    }
    const challengerWins = RPS_RULES[challengerChoice] === opponentChoice;
    return challengerWins
        ? { winnerUid: 'challenger', loserUid: 'opponent', outcome: 'win' }
        : { winnerUid: 'opponent', loserUid: 'challenger', outcome: 'win' };
}

async function finalizeMiniGameSession(
    sessionId: string,
    reason: 'complete' | 'timeout' | 'declined',
    actorId?: string
) {
    const session = miniGameSessions.get(sessionId);
    if (!session) return;
    if (session.timeout) {
        clearTimeout(session.timeout);
    }
    miniGameSessions.delete(sessionId);
    miniGamePairIndex.delete(getPairKey(session.challengerId, session.opponentId));
    rpsChallengeCooldowns.set(getDirectionalKey(session.challengerId, session.opponentId), Date.now());

    const challengerChoice = session.choices[session.challengerId];
    const opponentChoice = session.choices[session.opponentId];
    let winnerUid: string | undefined;
    let loserUid: string | undefined;
    let outcome: 'win' | 'draw' | 'forfeit' | 'declined' = 'draw';

    if (reason === 'declined') {
        outcome = 'declined';
    } else {
        const evaluation = evaluateRpsChoices(challengerChoice, opponentChoice);
        outcome = evaluation.outcome;
        if (evaluation.winnerUid === 'challenger') {
            winnerUid = session.challengerId;
            loserUid = session.opponentId;
        } else if (evaluation.winnerUid === 'opponent') {
            winnerUid = session.opponentId;
            loserUid = session.challengerId;
        }
    }
    if (reason === 'timeout' && session.phase === 'invite') {
        outcome = 'declined';
        actorId = actorId ?? session.opponentId;
    }

    const previousRatings: Record<string, number> = {
        [session.challengerId]: getUserRpsElo(session.challengerId),
        [session.opponentId]: getUserRpsElo(session.opponentId),
    };

    const basePayload: any = {
        type: 'mini-game-result',
        sessionId: session.id,
        challengerId: session.challengerId,
        opponentId: session.opponentId,
        gameType: session.gameType,
        choices: {
            [session.challengerId]: challengerChoice || null,
            [session.opponentId]: opponentChoice || null,
        },
        winnerUid: reason === 'declined' ? undefined : winnerUid,
        loserUid: reason === 'declined' ? undefined : loserUid,
        outcome,
        actorId,
    };

    if (winnerUid && loserUid && outcome !== 'draw') {
        try {
            const result = await axios.post(
                `${API_URL}/mini-game/rps-result`,
                {
                    challengerUid: session.challengerId,
                    opponentUid: session.opponentId,
                    winnerUid,
                },
                {
                    headers: {
                        Authorization: `Bearer ${serverInfo.SERVER_SECRET}`,
                    },
                }
            );
            const nextRatings = result?.data?.ratings;
            if (nextRatings) {
                basePayload.ratings = nextRatings;
                const ratingChanges: Record<string, number> = {};
                Object.entries(nextRatings).forEach(([uid, rating]) => {
                    const numericRating = typeof rating === 'number' ? rating : DEFAULT_RPS_ELO;
                    const delta = numericRating - (previousRatings[uid] ?? DEFAULT_RPS_ELO);
                    ratingChanges[uid] = delta;
                    const connected = connectedUsers.get(uid);
                    if (connected) {
                        connectedUsers.set(uid, { ...connected, rpsElo: numericRating });
                    }
                });
                basePayload.ratingChanges = ratingChanges;
            }
        } catch (error) {
            console.error('Failed to sync RPS elo', error);
        }
    }

    sendToUser(session.challengerId, basePayload);
    sendToUser(session.opponentId, basePayload);
}

async function handleMiniGameSideLock(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'mini-game-side-lock' }>
) {
    const requesterUid = ctx.ws.uid;
    if (!requesterUid) return;
    const { ownerEntry, opponentEntry } = message;
    if (!ownerEntry) return;
    if (ownerEntry.ownerUid !== requesterUid) {
        return;
    }
    const payload = {
        type: 'mini-game-side-lock',
        ownerEntry,
        opponentEntry,
    };
    sendToUser(ownerEntry.ownerUid, payload);
    if (ownerEntry.opponentUid) {
        sendToUser(ownerEntry.opponentUid, payload);
    }
}

async function handleMatchStatus(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'match-status' }>
) {
    if (message.status !== 'end') {
        return;
    }
    const viewerId = ctx.ws.uid;
    if (!viewerId) {
        return;
    }
    forceCloseMatchForUser(viewerId, ctx.wss, 'match-complete');
}

function forceCloseMatchForUser(
    uid: string | undefined,
    wss: WebSocketServer,
    reason?: string
) {
    if (!uid) return;
    const matchId = getPlayer(uid)?.currentMatchId;
    if (!matchId) {
        return;
    }
    const match = activeMatches.get(matchId);
    activeMatches.delete(matchId);
    endAddressSwap(matchId);
    endStream(matchId);

    const participants = match?.players ?? [{ uid, playerSlot: 0 as 0 | 1 }];

    participants.forEach((player) => {
        const entry = getPlayer(player.uid);
        if (entry) {
            setPlayerMatch(player.uid, undefined);
            if (player.uid !== uid && entry.ws?.readyState === WebSocket.OPEN) {
                entry.ws.send(
                    JSON.stringify({
                        type: 'match-force-close',
                        matchId,
                        opponentId: uid,
                        reason: reason ?? 'match-ended',
                    })
                );
            }
        }
    });

    if (participants.length > 1) {
        participants.forEach((player) => {
            const opponent = participants.find((target) => target.uid !== player.uid);
            if (opponent) {
                notifyHolePunchKill(issueTicket(matchId, player.uid, opponent.uid, player.playerSlot));
            }
        });
    }

    participants.filter((player) => !isGuest(player.uid)).forEach((player) => broadcastUserListForUser(player.uid));
    broadcastMatchListSnapshot(wss);
}

// ── subscribeLobby / unsubscribeLobby ─────────────────────────────────────────

const MAX_LOBBY_SUBSCRIPTIONS = 5;

async function handleSubscribeLobby(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'subscribeLobby' }>
) {
    const { lobbyId, pass } = message;
    const uid = ctx.ws.uid;
    if (!lobbyId?.trim() || !uid) return;

    const subs = userSubscriptions.get(uid) ?? new Set<string>();
    if (subs.size >= MAX_LOBBY_SUBSCRIPTIONS) {
        ctx.ws.send(JSON.stringify({ type: 'error', message: `Max ${MAX_LOBBY_SUBSCRIPTIONS} lobbies allowed` }));
        return;
    }

    if (!canEnterLobby(lobbyId, pass)) {
        ctx.ws.send(JSON.stringify({ type: 'error', message: 'Invalid password for lobby' }));
        return;
    }

    restoreLobbyPassword(lobbyId, pass, uid);

    cancelLobbyTimeout(lobbyId);
    subscribeUserToLobby(uid, lobbyId);
    broadcastUserList(lobbyId);
    broadcastLobbyCounts(ctx.wss);

    ctx.ws.send(JSON.stringify({ type: 'lobby-joined', lobbyId, isSubscription: true }));
}

function handleUnsubscribeLobby(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'unsubscribeLobby' }>
) {
    const uid = ctx.ws.uid;
    if (!uid || !message.lobbyId?.trim()) return;
    removeUserFromLobby(uid, message.lobbyId.trim(), ctx.wss);
    broadcastLobbyCounts(ctx.wss);
}

function handleUpdateLobbyGame(
    ctx: MessageContext,
    message: Extract<SignalMessage, { type: 'updateLobbyGame' }>
) {
    const { lobbyId, gameName } = message;
    if (!lobbyId?.trim()) return;
    const meta = lobbyMeta.get(lobbyId.trim());
    if (!meta) return;
    if (meta.ownerUid !== ctx.ws.uid) {
        ctx.ws.send(JSON.stringify({ type: 'error', message: 'Only the lobby owner can change its game' }));
        return;
    }
    lobbyMeta.set(lobbyId.trim(), { ...meta, gameName: gameName || undefined });
    broadcastLobbyCounts(ctx.wss);
}

// ── Ranked queue matching ─────────────────────────────────────────────────────

/** What the two measured through Cloudflare, otherwise an estimate. */
function rankedPing(a: ConnectedUser, b: ConnectedUser): number | null {
    return measuredPing(a.uid, b.uid) ?? estimatePing(a, b);
}

function tryRankMatch(_wss: WebSocketServer) {
    const entries = [...rankQueue.values()].filter(e => connectedUsers.has(e.uid));
    if (entries.length < 2) return;

    let bestA: string | null = null;
    let bestB: string | null = null;
    let bestScore = Infinity;

    for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
            const a = entries[i];
            const b = entries[j];

            if (a.gameName !== b.gameName) continue;

            const eloDiff = Math.abs(a.elo - b.elo);
            const sameCountry = a.countryCode && b.countryCode && a.countryCode === b.countryCode;

            const score = eloDiff + (sameCountry ? 0 : 300) + (rankedPing(connectedUsers.get(a.uid)!, connectedUsers.get(b.uid)!) ?? 999);

            if (score < bestScore) {
                bestScore = score;
                bestA = a.uid;
                bestB = b.uid;
            }
        }
    }

    if (!bestA || !bestB) return;

    const matchedGameName = entries.find(e => e.uid === bestA)?.gameName ?? 'sfiii3nr1';

    rankQueue.delete(bestA);
    rankQueue.delete(bestB);

    const userA = connectedUsers.get(bestA);
    const userB = connectedUsers.get(bestB);
    if (!userA || !userB) return;

    // Clear isRankQueued so the searching indicator disappears
    connectedUsers.set(bestA, { ...userA, isRankQueued: false } as ConnectedUser);
    connectedUsers.set(bestB, { ...userB, isRankQueued: false } as ConnectedUser);

    const ping = rankedPing(userA, userB);
    const pingSource = measuredPing(bestA, bestB) === null ? 'estimated' : 'measured';

    const matchId = randomUUID();

    const playerInfoA = {
        uid: bestA,
        userName: userA.userName ?? 'Unknown',
        countryCode: userA.countryCode ?? '',
        accountElo: typeof userA.accountElo === 'number' ? userA.accountElo : 1200,
        ping,
        pingSource,
        connectionQuality: userA.connectionQuality,
    };
    const playerInfoB = {
        uid: bestB,
        userName: userB.userName ?? 'Unknown',
        countryCode: userB.countryCode ?? '',
        accountElo: typeof userB.accountElo === 'number' ? userB.accountElo : 1200,
        ping,
        pingSource,
        connectionQuality: userB.connectionQuality,
    };

    // 30-second confirmation window — auto-cancel if neither accepts in time
    const timeout = setTimeout(() => {
        if (!pendingRankMatches.has(matchId)) return;
        pendingRankMatches.delete(matchId);
        sendToUser(bestA!, { type: 'rank-queue-timeout', matchId });
        sendToUser(bestB!, { type: 'rank-queue-timeout', matchId });
    }, 30_000);

    pendingRankMatches.set(matchId, { matchId, uidA: bestA, uidB: bestB, gameName: matchedGameName, accepted: new Set(), timeout });

    sendToUser(bestA, { type: 'rank-queue-pending', matchId, playerA: playerInfoA, playerB: playerInfoB });
    sendToUser(bestB, { type: 'rank-queue-pending', matchId, playerA: playerInfoA, playerB: playerInfoB });

    broadcastUserListForUser(bestA);
    broadcastUserListForUser(bestB);
}

function leaveRankedQueue(uid: string) {
    rankQueue.delete(uid);
    for (const [matchId, pending] of pendingRankMatches.entries()) {
        if (pending.uidA !== uid && pending.uidB !== uid) continue;
        clearTimeout(pending.timeout);
        pendingRankMatches.delete(matchId);
        const otherUid = pending.uidA === uid ? pending.uidB : pending.uidA;
        sendToUser(otherUid, { type: 'rank-queue-cancelled', matchId, reason: 'opponent-disconnected' });
    }
}

async function handleRankQueueAccept(ctx: MessageContext, message: Extract<SignalMessage, { type: 'rank-queue-accept' }>) {
    const { matchId, uid } = message;
    if (!ctx.ws.uid || uid !== ctx.ws.uid) return;

    const pending = pendingRankMatches.get(matchId);
    if (!pending) return;
    if (uid !== pending.uidA && uid !== pending.uidB) return;

    pending.accepted.add(uid);

    if (pending.accepted.has(pending.uidA) && pending.accepted.has(pending.uidB) && !pending.isStarting) {
        pending.isStarting = true;
        clearTimeout(pending.timeout);
        const relay = await createMatchLogins([pending.uidA, pending.uidB]);
        const replay = await recordMatch(pending.gameName, [pending.uidA, pending.uidB]);
        // Gone if a player left or declined in the meantime.
        const isGone = pendingRankMatches.get(matchId) !== pending;
        if (!isGone) pendingRankMatches.delete(matchId);
        if (isGone) return;
        if (relay.errors) {
            sendToUser(pending.uidA, { type: 'match-start-error', reason: relay.errors[0] });
            sendToUser(pending.uidB, { type: 'match-start-error', reason: relay.errors[1] });
            return;
        }
        startRankedMatch(pending.uidA, pending.uidB, ctx.wss, replay, relay.logins, pending.gameName, matchId);
    }
}

function handleRankQueueDecline(ctx: MessageContext, message: Extract<SignalMessage, { type: 'rank-queue-decline' }>) {
    const { matchId, uid } = message;
    if (!ctx.ws.uid || uid !== ctx.ws.uid) return;

    const pending = pendingRankMatches.get(matchId);
    if (!pending) return;
    if (uid !== pending.uidA && uid !== pending.uidB) return;

    clearTimeout(pending.timeout);
    pendingRankMatches.delete(matchId);

    const otherUid = uid === pending.uidA ? pending.uidB : pending.uidA;
    sendToUser(uid, { type: 'rank-queue-cancelled', matchId, reason: 'declined' });
    sendToUser(otherUid, { type: 'rank-queue-cancelled', matchId, reason: 'opponent-declined' });
}

function startRankedMatch(
    uidA: string,
    uidB: string,
    wss: WebSocketServer,
    replay: Recording,
    logins: RelayLogins,
    gameName?: string,
    matchId?: string
) {
    const userA = connectedUsers.get(uidA);
    const userB = connectedUsers.get(uidB);
    if (!userA || !userB) return;
    if (userA.ws?.readyState !== WebSocket.OPEN || userB.ws?.readyState !== WebSocket.OPEN) return;

    [uidA, uidB].forEach(cancelCodesFor);
    const resolvedMatchId = matchId ?? randomUUID();
    const resolvedGameName = gameName ?? null;
    const lobbyId = DEFAULT_LOBBY_ID;
    const serverPort = Number(serverInfo.PUNCH_PORT ?? 0) || 33334;
    beginAddressSwap(resolvedMatchId, [uidA, uidB]);

    const basePayload = {
        type: 'match-start',
        matchId: resolvedMatchId,
        lobbyId,
        gameName: resolvedGameName,
        serverHost: serverInfo.COTURN_IP,
        serverPort,
        requestedBy: 'ranked-queue',
        isRanked: true,
        replay,
    };

    if (userA.ws?.readyState === WebSocket.OPEN) {
        const ticket = issueTicket(resolvedMatchId, uidA, uidB, 0, { ranked: true, replay });
        userA.ws.send(JSON.stringify({ ...basePayload, playerSlot: 0, opponentUid: uidB, relay: logins[0], ticket }));
    }
    if (userB.ws?.readyState === WebSocket.OPEN) {
        const ticket = issueTicket(resolvedMatchId, uidB, uidA, 1, { ranked: true, replay });
        userB.ws.send(JSON.stringify({ ...basePayload, playerSlot: 1, opponentUid: uidA, relay: logins[1], ticket }));
    }

    activeMatches.set(resolvedMatchId, {
        id: resolvedMatchId,
        lobbyId,
        startedAt: Date.now(),
        gameName: resolvedGameName,
        players: [
            buildMatchPlayerEntry(userA, 0),
            buildMatchPlayerEntry(userB, 1),
        ],
    });

    connectedUsers.set(uidA, { ...userA, currentMatchId: resolvedMatchId });
    connectedUsers.set(uidB, { ...userB, currentMatchId: resolvedMatchId });

    broadcastUserListForUser(uidA);
    broadcastUserListForUser(uidB);
    broadcastMatchListSnapshot(wss);
}

/** The player who made the code is player 1. Works for any mix of guests and logged-in players. */
async function startCodeMatch(hostUid: string, joinerUid: string, gameName: string, isDirectChosen: boolean, wss: WebSocketServer) {
    const isDirect = isDirectChosen || isGuest(hostUid) || isGuest(joinerUid);
    const relay = isDirect ? undefined : await createMatchLogins([hostUid, joinerUid]);
    if (relay?.errors) {
        sendToUser(hostUid, { type: 'code-error', reason: relay.errors[0] });
        sendToUser(joinerUid, { type: 'code-error', reason: relay.errors[1] });
        return;
    }
    const replay = await recordMatch(gameName, [hostUid, joinerUid]);
    const found = [getPlayer(hostUid), getPlayer(joinerUid)];
    if (found.some((player) => !player || player.currentMatchId || player.ws.readyState !== WebSocket.OPEN)) {
        const reply = JSON.stringify({ type: 'code-error', reason: 'invalid-code' });
        found.forEach((player) => player?.ws.readyState === WebSocket.OPEN && player.ws.send(reply));
        return;
    }
    const players = found as (ConnectedUser | Guest)[];
    const accounts = players.filter((player) => !isGuest(player.uid));
    const hasGuest = accounts.length < players.length;
    const matchId = randomUUID();

    for (const { uid } of accounts) {
        leaveRankedQueue(uid);
        connectedUsers.set(uid, { ...connectedUsers.get(uid)!, isRankQueued: false });
    }

    if (relay) beginAddressSwap(matchId, [hostUid, joinerUid]);

    players.forEach((player, index) => {
        const slot = index as 0 | 1;
        const opponentUid = players[1 - index].uid;
        player.ws.send(
            JSON.stringify({
                type: 'match-start',
                matchId,
                lobbyId: DEFAULT_LOBBY_ID,
                gameName,
                serverHost: serverInfo.COTURN_IP,
                serverPort: HOLEPUNCH_PORT,
                requestedBy: 'match-code',
                playerUid: player.uid,
                opponentUid,
                playerSlot: slot,
                hasGuest,
                isDirect,
                relay: relay?.logins?.[slot],
                replay,
                ticket: issueTicket(matchId, player.uid, opponentUid, slot, {
                    ttlMs: hasGuest ? GUEST_TICKET_TTL_MS : undefined,
                    replay,
                }),
            })
        );
        setPlayerMatch(player.uid, matchId);
    });

    activeMatches.set(matchId, {
        id: matchId,
        lobbyId: DEFAULT_LOBBY_ID,
        startedAt: Date.now(),
        gameName,
        players: [buildMatchPlayerEntry(players[0], 0), buildMatchPlayerEntry(players[1], 1)],
    });

    accounts.forEach(({ uid }) => broadcastUserListForUser(uid));
    broadcastMatchListSnapshot(wss);
}
