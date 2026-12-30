// Talks to MediaMTX, which receives one copy of each stream and forwards it to the viewers. Only its
// UDP media port is public. Players and viewers reach the rest through the websocket server, so nobody
// can send or watch without being allowed to here first.
import { MEDIA_API_URL, MEDIA_URL } from '../../config';

const REQUEST_TIMEOUT_MS = 8_000;
const READY_POLL_MS = 200;
const READY_TIMEOUT_MS = 10_000;

export type MediaSession = { answer: string; url: string };
export type PathStats = { ready: boolean; received: number; sent: number };

const pathOf = (matchId: string) => `match-${matchId}`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function openSession(matchId: string, protocol: 'whip' | 'whep', offer: string): Promise<MediaSession> {
    const response = await fetch(`${MEDIA_URL}/${pathOf(matchId)}/${protocol}`, {
        method: 'POST',
        headers: { 'content-type': 'application/sdp' },
        body: offer,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.text();
    const location = response.headers.get('location');
    if (response.status !== 201 || !location) throw new Error(`media server answered ${response.status}: ${body.slice(0, 200)}`);
    return { answer: body, url: new URL(location, response.url).href };
}

export const openSender = (matchId: string, offer: string) => openSession(matchId, 'whip', offer);
export const openViewer = (matchId: string, offer: string) => openSession(matchId, 'whep', offer);

/** The session may already be gone, which is just as good. */
export function closeSession(url: string | undefined) {
    if (!url) return;
    fetch(url, { method: 'DELETE', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch((error) => {
        console.warn('Could not close a stream session:', error.message);
    });
}

/** Null when nothing is being sent for this match. Throws when the media server can't be reached. */
export async function readPath(matchId: string): Promise<PathStats | null> {
    // Asking for one path that isn't there yet would fill the media server's log with errors.
    const response = await fetch(`${MEDIA_API_URL}/v3/paths/list?itemsPerPage=1000`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`media server answered ${response.status}`);
    const { items }: any = await response.json();
    const path = items?.find((item: any) => item.name === pathOf(matchId));
    if (!path) return null;
    return { ready: path.ready === true, received: Number(path.bytesReceived) || 0, sent: Number(path.bytesSent) || 0 };
}

/** Resolves to false when no picture arrives in time. */
export async function waitUntilReady(matchId: string, isStillWanted: () => boolean): Promise<boolean> {
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline && isStillWanted()) {
        if ((await readPath(matchId))?.ready) return true;
        await sleep(READY_POLL_MS);
    }
    return false;
}
