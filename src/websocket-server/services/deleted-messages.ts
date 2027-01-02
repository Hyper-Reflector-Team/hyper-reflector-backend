import axios from 'axios';
import { randomUUID } from 'crypto';

import { API_URL } from '../config';

const serverInfo = require('../../../keys/server.ts');

const MAX_REMEMBERED = 200;

type ChatMessage = { senderUid: string; senderName: string; text: string };

/** Lobby -> its latest messages, so a deleted one can be traced to who wrote it. */
const recent = new Map<string, Map<string, ChatMessage>>();

/** Returns the message's id. The app suggests one, which is only kept while it's unique in the lobby. */
export function rememberMessage(lobbyId: string, suggestedId: unknown, message: ChatMessage): string {
    const messages = recent.get(lobbyId) ?? new Map<string, ChatMessage>();
    const isUsable = typeof suggestedId === 'string' && suggestedId.length > 0 && suggestedId.length <= 200 && !messages.has(suggestedId);
    const id = isUsable ? suggestedId : randomUUID();
    messages.set(id, message);
    if (messages.size > MAX_REMEMBERED) messages.delete(messages.keys().next().value!);
    recent.set(lobbyId, messages);
    return id;
}

export const findMessage = (lobbyId: string, id: string) => recent.get(lobbyId)?.get(id);
export const forgetMessage = (lobbyId: string, id: string) => recent.get(lobbyId)?.delete(id);
export const forgetLobbyMessages = (lobbyId: string) => recent.delete(lobbyId);

export function logDeletedMessage(byUid: string, { senderUid, senderName, text }: ChatMessage) {
    const body = { byUid, targetUid: senderUid, targetName: senderName, text };
    axios
        .post(`${API_URL}/log-deleted-message`, body, { headers: { Authorization: `Bearer ${serverInfo.SERVER_SECRET}` }, timeout: 5000 })
        .catch((error) => console.warn('Could not log a deleted message:', error.message));
}
