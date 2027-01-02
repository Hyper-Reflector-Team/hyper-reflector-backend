const serverInfo = require('../../keys/server.ts');

export const SIGNAL_PORT = Number(process.env.VNEW_SIGNAL_PORT ?? 3004);
// The API runs on the same machine, so these requests and the secret they carry never leave it.
export const API_URL = `http://127.0.0.1:${serverInfo.API_PORT}`;
export const DEFAULT_LOBBY_ID = process.env.VNEW_DEFAULT_LOBBY ?? 'Hyper Reflector';
// Mock matches are recorded either way. Off until the emulator survives losing the replay appliance mid-match.
export const RECORD_MATCHES = process.env.VNEW_RECORD_MATCHES === '1';
export const HEARTBEAT_INTERVAL_MS = Number(process.env.VNEW_HEARTBEAT ?? 30000);
export const HEARTBEAT_TERMINATE_AFTER_MS = 90000;
export const MAX_MESSAGE_BYTES = 256 * 1024;
export const JOIN_REFUSED_CLOSE_CODE = 4001;
export const RATE_LIMITED_CLOSE_CODE = 4029;
export const BANNED_CLOSE_CODE = 4003;
/** What one IP address may do in total. See services/ip-limits.ts. */
export const IP_LIMITS = {
    connections: 20,
    connectionsPerMinute: 30,
    failedLoginsPer10Min: 10,
    // Joining a lobby of 60 took one player about 200 messages, nearly all of them ping checks.
    messagesPer10s: 1000,
    chatPer10s: 15,
    newLobbiesPer10Min: 10,
    streamsWatched: 4,
};
/** Multiplies all of IP_LIMITS. Tests raise it, since they run many players on one machine. */
export const IP_LIMIT_SCALE = Number(process.env.VNEW_IP_LIMIT_SCALE ?? 1);
/** Multiplies the wait between chat messages. Tests that chat quickly set it to 0. */
export const CHAT_COOLDOWN_SCALE = Number(process.env.VNEW_CHAT_COOLDOWN ?? 1);
export const MATCH_CODE_TTL_MS = Number(process.env.VNEW_MATCH_CODE_TTL ?? 10 * 60_000);
export const CHALLENGE_TTL_MS = Number(process.env.VNEW_CHALLENGE_TTL ?? 60_000);
/** How often to ask Cloudflare whether matches can start. */
export const RELAY_CHECK_MS = Number(process.env.VNEW_RELAY_CHECK ?? 60_000);
export const GUEST_TICKET_TTL_MS = 2 * 60_000;
export const LOBBY_IDLE_TIMEOUT_MS = Number(process.env.VNEW_LOBBY_IDLE_TIMEOUT ?? 30000);
// Set this when a reverse proxy on this machine sits in front. Direct connections are still never trusted.
export const TRUST_PROXY = process.env.VNEW_TRUST_PROXY === '1';

// Match streams. MediaMTX has to be running, see deploy/mediamtx.yml.
export const STREAMS_ENABLED = process.env.VNEW_STREAMS === '1';
export const MEDIA_URL = process.env.VNEW_MEDIA_URL ?? 'http://127.0.0.1:8889';
export const MEDIA_API_URL = process.env.VNEW_MEDIA_API_URL ?? 'http://127.0.0.1:9997';
export const STREAM_HEIGHT = Number(process.env.VNEW_STREAM_HEIGHT ?? 480);
export const STREAM_KBPS = Number(process.env.VNEW_STREAM_KBPS ?? 1000);
export const MAX_STREAMS = Number(process.env.VNEW_MAX_STREAMS ?? 3);
export const MAX_STREAM_VIEWERS = Number(process.env.VNEW_MAX_STREAM_VIEWERS ?? 10);
export const STREAM_MONTHLY_GB = Number(process.env.VNEW_STREAM_MONTHLY_GB ?? 700);
export const STREAM_DAILY_GB = Number(process.env.VNEW_STREAM_DAILY_GB ?? 50);
// Without a file, the count starts over whenever the server restarts.
export const STREAM_USAGE_FILE = process.env.VNEW_STREAM_USAGE_FILE ?? '';
