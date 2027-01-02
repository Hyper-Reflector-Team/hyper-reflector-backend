// How long one player waits between chat messages. The app shows the same waits (utils/chatCooldown.ts).
import { CHAT_COOLDOWN_SCALE } from '../config';

const MESSAGE_WAIT_MS = 2_000;
const STICKER_WAIT_MS = 5_000;
/** Messages can arrive a little closer together than they were sent. */
const SLACK_MS = 300;

type Chat = 'lobby' | 'stream';
type LastSent = { messageAt: number; stickerAt: number };

/** Kept while a player reconnects, so that doesn't get around the wait. */
const lastSent = new Map<string, LastSent>();

const isSticker = (text: string) => /^:[a-z0-9_-]+:$/i.test(text.trim());

setInterval(() => {
    const oldest = Date.now() - STICKER_WAIT_MS * CHAT_COOLDOWN_SCALE;
    for (const [key, { messageAt }] of lastSent) if (messageAt < oldest) lastSent.delete(key);
}, 60_000).unref();

/** False when the player has to wait. Otherwise their next wait starts now. */
export function takeChatTurn(uid: string, chat: Chat, text: string): boolean {
    const now = Date.now();
    const key = `${chat}:${uid}`;
    const last = lastSent.get(key) ?? { messageAt: 0, stickerAt: 0 };
    const sticker = isSticker(text);
    const hasWaited = (since: number, waitMs: number) => now - since >= waitMs * CHAT_COOLDOWN_SCALE - SLACK_MS;
    if (!hasWaited(last.messageAt, MESSAGE_WAIT_MS) || (sticker && !hasWaited(last.stickerAt, STICKER_WAIT_MS))) return false;
    lastSent.set(key, { messageAt: now, stickerAt: sticker ? now : last.stickerAt });
    return true;
}
