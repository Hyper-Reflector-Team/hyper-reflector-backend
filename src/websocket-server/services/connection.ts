// What each app reports about its own connection. Other players see the kind of connection and whether it's
// steady. Only the server uses the time to Cloudflare, to estimate pings.
import { connectedUsers } from '../state';
import { Connection, ConnectionIssue } from '../types';
import { broadcastUserListForUser } from './lobby';
import { sendEstimates } from './ping';
import { createRateLimiter } from './rate-limit';

/** Smaller changes aren't worth telling everyone about. */
const MIN_CHANGE_MS = 5;
const MAX_MS = 2000;
const ISSUES: ConnectionIssue[] = ['loss', 'spikes', 'jitter'];
const ADAPTERS = ['wifi', 'wired'] as const;

// Every change goes out to the whole lobby. The app waits at least 30 seconds between reports.
const reports = createRateLimiter(10, 60_000);

const inRange = (value: unknown, max: number): value is number => typeof value === 'number' && value >= 0 && value <= max;
const rounded = (value: unknown, max: number) => (inRange(value, max) ? Math.round(value * 10) / 10 : 0);

/** Null when it makes no sense. */
export function readConnection(data: unknown): Connection | null {
    const { ms, issue, lossPercent, jitterMs, adapter } = (data ?? {}) as Record<string, unknown>;
    if (!inRange(ms, MAX_MS)) return null;
    return {
        ms,
        quality: {
            adapter: ADAPTERS.find((known) => known === adapter) ?? 'unknown',
            issue: ISSUES.find((known) => known === issue) ?? null,
            lossPercent: rounded(lossPercent, 100),
            jitterMs: rounded(jitterMs, MAX_MS),
        },
    };
}

export function updateConnection(uid: string, data: unknown) {
    const connection = readConnection(data);
    const user = connectedUsers.get(uid);
    if (!user || !connection || reports.isBlocked(uid)) return;
    reports.hit(uid);

    const { connection: previous, connectionQuality } = user;
    const updated = { ...user, connection, connectionQuality: connection.quality };
    connectedUsers.set(uid, updated);
    if (JSON.stringify(connectionQuality) !== JSON.stringify(connection.quality)) broadcastUserListForUser(uid);
    if (!previous || Math.abs(previous.ms - connection.ms) >= MIN_CHANGE_MS) sendEstimates(updated);
}
