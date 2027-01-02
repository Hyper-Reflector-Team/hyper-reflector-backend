// Decides who streams a match and who may watch it. A match has at most one stream: both screens show
// the same game, so the other player is only a backup. Players don't send anything until someone watches.
import { randomUUID } from 'crypto';
import WebSocket from 'ws';

import { takeChatTurn } from '../chat-cooldown';
import { MAX_STREAMS, MAX_STREAM_VIEWERS, STREAM_HEIGHT, STREAM_KBPS, STREAMS_ENABLED } from '../../config';
import { activeMatches, connectedUsers, lobbies, lobbyMeta } from '../../state';
import { SignalMessage } from '../../types';
import { maxStreamsWatched } from '../ip-limits';
import { isPriority, limitFactor } from '../priority';
import { createRateLimiter } from '../rate-limit';
import { closeSession, openSender, openViewer, readPath, waitUntilReady } from './media-server';
import { addUsage, isBudgetNearlySpent, isBudgetSpent } from './usage';

const { isTestAccount } = require('../../../shared/mock-players');
const { isActive } = require('../../../shared/punishment');
const { isStaff } = require('../../../shared/roles');

const MAX_OFFER_LENGTH = 20_000;
const MAX_CHAT_LENGTH = 120;
const START_TIMEOUT_MS = 20_000;
/** How long a player keeps sending after the last viewer leaves. */
const IDLE_MS = Number(process.env.VNEW_STREAM_IDLE ?? 20_000);
const JOIN_TIMEOUT_MS = 20_000;
const CHECK_EVERY_MS = Number(process.env.VNEW_STREAM_CHECK ?? 5_000);
/** The app keeps to STREAM_KBPS. Anything well past that is a modified app. */
const CUTOFF_KBPS = STREAM_KBPS * 2;
const CHECKS_OVER_CUTOFF = 2;

type StreamMessage = Extract<SignalMessage, { type: `stream-${string}` }>;
type Refusal = 'unavailable' | 'not-streamed' | 'full' | 'busy' | 'limit-reached' | 'private' | 'too-many-tries' | 'replaced' | 'network-full';
type Settings = { streamMatches: boolean; allowOpponent: boolean };
type Viewer = { session?: string; waitingSince: number };
type Sender = {
    uid: string;
    session?: string;
    isLive: boolean;
    timeout: NodeJS.Timeout;
    received: number;
    sent: number;
    checkedAt: number;
    checksOverCutoff: number;
};
type Stream = {
    matchId: string;
    /** Players who can send, in the order they'd be picked. */
    ready: string[];
    /** In the order they joined. */
    viewers: Map<string, Viewer>;
    /** Started by a priority user after the bandwidth allowance ran out, so only they can watch it. */
    isPastLimit?: boolean;
    sender?: Sender;
    idleTimer?: NodeJS.Timeout;
};

const settings = new Map<string, Settings>();
const streams = new Map<string, Stream>();
/** Match -> players who were cut off. Outlives the stream, so they can't just start again. */
const cutOff = new Map<string, Set<string>>();
/** Mock match -> the test account running it on their own PC. Only they can stream and watch it. */
const mockMatches = new Map<string, string>();
/** The media server only accepts ids like this. */
const MATCH_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const watchLimiter = createRateLimiter(30, 60_000, limitFactor);
const chatLimiter = createRateLimiter(8, 10_000, limitFactor);
let onStreamsChanged = () => {};

/** Called whenever a stream appears, disappears or gains or loses a viewer. */
export function onStreamChange(listener: () => void) {
    onStreamsChanged = listener;
}

export const isStreamMessage = (message: SignalMessage): message is StreamMessage => message.type?.startsWith('stream-');

export function streamInfo(matchId: string): { viewers: number } | null {
    const stream = streams.get(matchId);
    return stream?.ready.length ? { viewers: stream.viewers.size } : null;
}

function send(uid: string, payload: { type: `stream-${string}`; [key: string]: unknown }) {
    const socket = connectedUsers.get(uid)?.ws;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

const tellViewers = (stream: Stream, type: `stream-${string}`, details: Record<string, unknown> = {}) =>
    stream.viewers.forEach((_, uid) => send(uid, { ...details, type, matchId: stream.matchId }));

function viewersChanged(stream: Stream) {
    tellViewers(stream, 'stream-viewers', { viewers: stream.viewers.size });
    onStreamsChanged();
}

const isUsableOffer = (sdp: unknown): sdp is string => typeof sdp === 'string' && sdp.length > 0 && sdp.length <= MAX_OFFER_LENGTH;

/** Streaming your own matches counts as agreeing to be streamed. */
function allowsStreaming(uid: string) {
    const chosen = settings.get(uid);
    return !!chosen && (chosen.streamMatches || chosen.allowOpponent);
}

function mayStream(uid: string, matchId: string) {
    if (mockMatches.has(matchId)) return STREAMS_ENABLED && mockMatches.get(matchId) === uid;
    const match = activeMatches.get(matchId);
    return (
        STREAMS_ENABLED &&
        !!match?.players.some((player) => player.uid === uid) &&
        settings.get(uid)?.streamMatches === true &&
        match.players.every((player) => allowsStreaming(player.uid))
    );
}

// ── Sending ──────────────────────────────────────────────────────────────────

function startSender(stream: Stream) {
    clearTimeout(stream.idleTimer);
    if (stream.sender || !stream.viewers.size) return;
    const uid = stream.ready[0];
    if (!uid) return endStream(stream.matchId);

    const sender: Sender = {
        uid,
        isLive: false,
        timeout: setTimeout(() => replaceSender(stream, sender, 'failed'), START_TIMEOUT_MS),
        received: 0,
        sent: 0,
        checkedAt: Date.now(),
        checksOverCutoff: 0,
    };
    stream.sender = sender;
    send(uid, { type: 'stream-go', matchId: stream.matchId, height: STREAM_HEIGHT, kbps: STREAM_KBPS });
}

function stopSender(stream: Stream, reason: string) {
    const { sender } = stream;
    if (!sender) return;
    stream.sender = undefined;
    clearTimeout(sender.timeout);
    closeSession(sender.session);
    send(sender.uid, { type: 'stream-stop', matchId: stream.matchId, reason });
    // The media server drops the viewers along with the stream they were watching.
    for (const viewer of stream.viewers.values()) {
        viewer.session = undefined;
        viewer.waitingSince = Date.now();
    }
}

/** Takes this player out and hands the stream to the other one, or ends it when there is nobody left. */
function replaceSender(stream: Stream, sender: Sender, reason: string) {
    if (stream.sender !== sender) return;
    stream.ready = stream.ready.filter((uid) => uid !== sender.uid);
    stopSender(stream, reason);
    if (stream.ready.length) tellViewers(stream, 'stream-paused');
    startSender(stream);
    if (!stream.ready.length) endStream(stream.matchId);
    onStreamsChanged();
}

async function publish(uid: string, matchId: string, sdp: string) {
    const stream = streams.get(matchId);
    const sender = stream?.sender;
    if (!stream || !sender || sender.uid !== uid || sender.session !== undefined) return;
    sender.session = '';
    const isCurrent = () => stream.sender === sender;
    try {
        const session = await openSender(matchId, sdp);
        if (!isCurrent()) return closeSession(session.url);
        sender.session = session.url;
        send(uid, { type: 'stream-answer', matchId, role: 'sender', sdp: session.answer });

        const isReady = await waitUntilReady(matchId, isCurrent);
        if (!isCurrent()) return;
        if (!isReady) return replaceSender(stream, sender, 'failed');
        clearTimeout(sender.timeout);
        sender.isLive = true;
        sender.checkedAt = Date.now();
        tellViewers(stream, 'stream-live');
        for (const viewer of stream.viewers.values()) viewer.waitingSince = Date.now();
    } catch (error: any) {
        console.warn('Could not start a stream:', error.message);
        replaceSender(stream, sender, 'failed');
    }
}

/** The server never sees a mock match start, so its first offer registers it. */
function registerMock(uid: string, matchId: string) {
    if (!isTestAccount(uid) || !MATCH_ID.test(matchId) || activeMatches.has(matchId) || mockMatches.has(matchId)) return;
    mockMatches.set(matchId, uid);
}

function offer(uid: string, matchId: string) {
    if (!mayStream(uid, matchId)) return send(uid, { type: 'stream-stop', matchId, reason: 'not-allowed' });
    const stream = streams.get(matchId) ?? { matchId, ready: [], viewers: new Map<string, Viewer>() };
    if (cutOff.get(matchId)?.has(uid) || stream.ready.includes(uid)) return;
    streams.set(matchId, stream);
    stream.ready.push(uid);
    onStreamsChanged();
}

function withdraw(uid: string, matchId: string) {
    const stream = streams.get(matchId);
    if (!stream?.ready.includes(uid)) return;
    if (stream.sender?.uid === uid) return replaceSender(stream, stream.sender, 'stopped');
    stream.ready = stream.ready.filter((ready) => ready !== uid);
    if (!stream.ready.length) endStream(matchId);
    onStreamsChanged();
}

export function endStream(matchId: string) {
    const stream = streams.get(matchId);
    if (!stream) return;
    streams.delete(matchId);
    mockMatches.delete(matchId);
    clearTimeout(stream.idleTimer);
    const { viewers } = stream;
    stopSender(stream, 'ended');
    viewers.forEach((viewer) => closeSession(viewer.session));
    tellViewers(stream, 'stream-ended');
    viewers.clear();
    onStreamsChanged();
}

// ── Watching ─────────────────────────────────────────────────────────────────

/** Whether this match is something this user could watch at all. */
function whyPrivate(uid: string, matchId: string): Refusal | null {
    if (mockMatches.has(matchId)) return mockMatches.get(matchId) === uid ? null : 'not-streamed';
    const match = activeMatches.get(matchId);
    if (!match || match.players.some((player) => player.uid === uid)) return 'not-streamed';
    return lobbyMeta.get(match.lobbyId)?.isPrivate && !lobbies.get(match.lobbyId)?.has(uid) ? 'private' : null;
}

const isFull = (stream: Stream) =>
    stream.viewers.size >= (isBudgetNearlySpent() ? Math.ceil(MAX_STREAM_VIEWERS / 2) : MAX_STREAM_VIEWERS);

/** Takes the spot of whoever joined last. Priority users keep theirs, so with only them watching the stream gets one more viewer. */
function makeRoom(stream: Stream) {
    const uid = [...stream.viewers.keys()].filter((viewer) => !isPriority(viewer)).pop();
    if (!uid) return;
    send(uid, { type: 'stream-refused', matchId: stream.matchId, reason: 'replaced' });
    closeSession(stream.viewers.get(uid)?.session);
    stream.viewers.delete(uid);
}

/** Whether others at the same IP address already watch as much as it may. */
function isNetworkFull(uid: string) {
    const addressOf = (user: string) => connectedUsers.get(user)?.ws.address ?? '';
    const address = addressOf(uid);
    const viewers = [...streams.values()].flatMap((stream) => [...stream.viewers.keys()]);
    return viewers.filter((viewer) => viewer !== uid && addressOf(viewer) === address).length >= maxStreamsWatched(address);
}

function whyRefused(uid: string, matchId: string): Refusal | null {
    const stream = streams.get(matchId);
    if (!STREAMS_ENABLED) return 'unavailable';
    if (watchLimiter.isBlocked(uid)) return 'too-many-tries';
    if (!stream?.ready.length) return 'not-streamed';
    const reason = whyPrivate(uid, matchId);
    if (reason) return reason;
    if (stream.viewers.has(uid)) return null;
    if (isNetworkFull(uid)) return 'network-full';
    if (isPriority(uid)) return null;
    if (isFull(stream)) return 'full';
    if (stream.sender) return stream.isPastLimit && isBudgetSpent() ? 'limit-reached' : null;
    if (isBudgetSpent()) return 'limit-reached';
    if ([...streams.values()].filter((other) => other.sender).length >= MAX_STREAMS) return 'busy';
    return null;
}

function watch(uid: string, matchId: string) {
    const reason = whyRefused(uid, matchId);
    watchLimiter.hit(uid);
    if (reason) return send(uid, { type: 'stream-refused', matchId, reason });

    const stream = streams.get(matchId)!;
    stopWatching(uid, matchId);
    if (!stream.viewers.has(uid)) {
        if (isFull(stream)) makeRoom(stream);
        stream.viewers.set(uid, { waitingSince: Date.now() });
    }
    if (!stream.sender) stream.isPastLimit = isBudgetSpent();
    clearTimeout(stream.idleTimer);
    if (stream.sender?.isLive) send(uid, { type: 'stream-live', matchId });
    else startSender(stream);
    viewersChanged(stream);
}

async function joinStream(uid: string, matchId: string, sdp: string) {
    const stream = streams.get(matchId);
    const viewer = stream?.viewers.get(uid);
    const sender = stream?.sender;
    if (!stream || !viewer || !sender?.isLive) return;
    closeSession(viewer.session);
    viewer.session = undefined;
    try {
        const session = await openViewer(matchId, sdp);
        if (stream.sender !== sender || stream.viewers.get(uid) !== viewer) return closeSession(session.url);
        closeSession(viewer.session);
        viewer.session = session.url;
        send(uid, { type: 'stream-answer', matchId, role: 'viewer', sdp: session.answer });
    } catch (error: any) {
        console.warn('Could not add a viewer:', error.message);
        // While the sender is being replaced this is expected, and the viewer gets another turn.
        if (stream.sender !== sender || stream.viewers.get(uid) !== viewer) return;
        stopWatching(uid);
        send(uid, { type: 'stream-refused', matchId, reason: 'unavailable' });
    }
}

/** One stream per viewer, so starting another one leaves the rest. */
function stopWatching(uid: string, except?: string) {
    for (const stream of streams.values()) {
        const viewer = stream.viewers.get(uid);
        if (!viewer || stream.matchId === except) continue;
        stream.viewers.delete(uid);
        closeSession(viewer.session);
        if (!stream.viewers.size) {
            clearTimeout(stream.idleTimer);
            stream.idleTimer = setTimeout(() => stopSender(stream, 'nobody-watching'), IDLE_MS);
        }
        viewersChanged(stream);
    }
}

/** Only people watching the match can write or read this. */
function chat(uid: string, matchId: string, text: unknown) {
    const stream = streams.get(matchId);
    const message = typeof text === 'string' ? text.trim().slice(0, MAX_CHAT_LENGTH) : '';
    if (!stream?.viewers.has(uid) || !message) return;
    const sender = connectedUsers.get(uid);
    if (isActive(sender?.mute)) return send(uid, { type: 'stream-chat-refused', matchId, reason: 'muted' });
    if (chatLimiter.isBlocked(uid) || (!isStaff(sender?.role) && !takeChatTurn(uid, 'stream', message))) return send(uid, { type: 'stream-chat-refused', matchId, reason: 'too-fast' });
    chatLimiter.hit(uid);
    tellViewers(stream, 'stream-chat', {
        id: randomUUID(),
        text: message,
        sentAt: Date.now(),
        sender: { uid, userName: sender?.userName, userProfilePic: sender?.userProfilePic, userTitle: sender?.userTitle, isModerator: sender?.isModerator },
    });
}

// ── Messages and upkeep ──────────────────────────────────────────────────────

function changeSettings(uid: string, message: Extract<StreamMessage, { type: 'stream-settings' }>) {
    settings.set(uid, { streamMatches: message.streamMatches === true, allowOpponent: message.allowOpponent === true });
    send(uid, { type: 'stream-config', enabled: STREAMS_ENABLED });
    for (const stream of [...streams.values()]) {
        for (const ready of [...stream.ready]) {
            if (mayStream(ready, stream.matchId)) continue;
            withdraw(ready, stream.matchId);
            send(ready, { type: 'stream-stop', matchId: stream.matchId, reason: 'not-allowed' });
        }
    }
}

export async function handleStreamMessage(uid: string, message: StreamMessage) {
    if (message.type === 'stream-settings') return changeSettings(uid, message);
    if (message.type === 'stream-leave') return stopWatching(uid);
    const { matchId } = message;
    if (typeof matchId !== 'string') return;

    switch (message.type) {
        case 'stream-offer':
            if (message.mock === true) registerMock(uid, matchId);
            return offer(uid, matchId);
        case 'stream-withdraw':
            return withdraw(uid, matchId);
        case 'stream-publish':
            if (isUsableOffer(message.sdp)) await publish(uid, matchId, message.sdp);
            return;
        case 'stream-chat':
            return chat(uid, matchId, message.text);
        case 'stream-watch':
            return watch(uid, matchId);
        case 'stream-join':
            if (isUsableOffer(message.sdp)) await joinStream(uid, matchId, message.sdp);
    }
}

/** Call when a player's connection ends. */
export function forgetStreamUser(uid: string) {
    settings.delete(uid);
    stopWatching(uid);
    for (const stream of [...streams.values()]) withdraw(uid, stream.matchId);
}

async function checkSender(stream: Stream, sender: Sender) {
    const path = await readPath(stream.matchId);
    if (stream.sender !== sender) return;
    if (!path?.ready) return replaceSender(stream, sender, 'lost');

    const now = Date.now();
    const received = path.received - sender.received;
    const kbps = (received * 8) / (now - sender.checkedAt);
    addUsage(received + Math.max(0, path.sent - sender.sent));
    Object.assign(sender, { received: path.received, sent: path.sent, checkedAt: now });
    sender.checksOverCutoff = kbps > CUTOFF_KBPS ? sender.checksOverCutoff + 1 : 0;
    if (sender.checksOverCutoff >= CHECKS_OVER_CUTOFF) {
        console.warn(`Cut off a stream from ${sender.uid} at ${Math.round(kbps)} kbps`);
        cutOff.set(stream.matchId, (cutOff.get(stream.matchId) ?? new Set()).add(sender.uid));
        replaceSender(stream, sender, 'too-fast');
    }
}

if (STREAMS_ENABLED) {
    setInterval(() => {
        for (const matchId of cutOff.keys()) if (!activeMatches.has(matchId)) cutOff.delete(matchId);
        for (const stream of [...streams.values()]) {
            if (!activeMatches.has(stream.matchId) && !mockMatches.has(stream.matchId)) {
                endStream(stream.matchId);
                continue;
            }
            const { sender } = stream;
            if (!sender?.isLive) continue;
            checkSender(stream, sender).catch((error) => console.warn('Could not check a stream:', error.message));
            for (const [uid, viewer] of stream.viewers) {
                if (viewer.session || Date.now() - viewer.waitingSince < JOIN_TIMEOUT_MS) continue;
                send(uid, { type: 'stream-ended', matchId: stream.matchId });
                stopWatching(uid);
            }
        }
    }, CHECK_EVERY_MS).unref();
}
