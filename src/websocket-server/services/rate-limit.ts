import { isIPv6 } from 'net';

/**
 * Allows `limit` hits per window, or a multiple of it for keys with a higher `factorFor`. Reaching the limit
 * blocks the key for a full window from that moment.
 */
export function createRateLimiter(limit: number, windowMs: number, factorFor: (key: string) => number = () => 1) {
    const entries = new Map<string, { hits: number; resetAt: number }>();

    const isReached = (key: string, hits: number) => hits >= limit && hits >= limit * factorFor(key);

    const current = (key: string, now: number) => {
        const entry = entries.get(key);
        if (entry && entry.resetAt > now) return entry;
        entries.delete(key);
        return undefined;
    };

    setInterval(() => {
        const now = Date.now();
        for (const key of entries.keys()) current(key, now);
    }, windowMs).unref();

    return {
        isBlocked: (key: string, now = Date.now()) => isReached(key, current(key, now)?.hits ?? 0),
        /** Returns the hits so far. */
        hit(key: string, now = Date.now()) {
            const entry = current(key, now) ?? { hits: 0, resetAt: now + windowMs };
            const wasReached = isReached(key, entry.hits);
            entry.hits++;
            if (!wasReached && isReached(key, entry.hits)) entry.resetAt = now + windowMs;
            entries.set(key, entry);
            return entry.hits;
        },
    };
}

/** One IPv6 customer usually owns a whole /64, so those addresses count as one. */
export function addressKey(address: string | undefined): string {
    const plain = (address ?? 'unknown').replace(/^::ffff:(?=\d+\.)/i, '').split('%')[0];
    if (!isIPv6(plain)) return plain;
    const [head, tail] = plain.split('::');
    const groups = head ? head.split(':') : [];
    if (tail !== undefined) {
        const tailGroups = tail ? tail.split(':') : [];
        while (groups.length + tailGroups.length < 8) groups.push('0');
        groups.push(...tailGroups);
    }
    return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(':')}::/64`;
}
