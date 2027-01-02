import axios from 'axios';
import geoip from 'fast-geoip';
import { IncomingMessage } from 'http';

import { connectedUsers, userLobby } from '../state';
import { ConnectedUser, MessageContext } from '../types';
import { broadcastUserList, syncUserToLobby } from './lobby';
import { estimatePing } from './ping-estimate';
import { API_URL, DEFAULT_LOBBY_ID, TRUST_PROXY } from '../config';

const serverInfo = require('../../../keys/server.ts');

const LOCAL_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

export function extractClientIp(req: IncomingMessage) {
    const behindProxy = TRUST_PROXY && LOCAL_ADDRESSES.has(req.socket?.remoteAddress ?? '');
    const forwarded = behindProxy ? req.headers['x-forwarded-for'] : undefined;
    if (typeof forwarded === 'string' && forwarded.length > 0) {
        return forwarded.split(',').pop()!.trim();
    }

    const ip =
        (behindProxy ? (req.headers['x-real-ip'] as string | undefined) : undefined) ||
        req.socket?.remoteAddress ||
        (req.connection as any)?.remoteAddress ||
        '';

    if (ip.includes('::ffff:')) return ip.split('::ffff:')[1];
    if (!ip || ip === '::1') return '127.0.0.1';

    return ip;
}

export async function populateGeoForUser(ctx: MessageContext, user: ConnectedUser) {
    const ip = extractClientIp(ctx.req);
    ctx.logger.log('extracted ip for user', user.uid, ip);

    if (!ip) return;

    const geo = await geoip.lookup(ip);
    if (!geo) {
        ctx.logger.warn('geo lookup failed for IP:', ip);
        return;
    }

    const geoData = {
        pingLat: geo.ll[0],
        pingLon: geo.ll[1],
        countryCode: geo.country || 'xx',
        ip,
    };

    const body = {
        userData: geoData,
        uid: user.uid,
    };

    try {
        await axios.post(
            `${API_URL}/update-user-ping`,
            body,
            {
                headers: {
                    'Content-Type': 'application/json',
                    Authorization: `Bearer ${serverInfo.SERVER_SECRET}`,
                },
            }
        );
    } catch (error) {
        ctx.logger.error('Geo update failed:', error);
    }

    const current = connectedUsers.get(user.uid);
    if (!current || current.ws !== ctx.ws) return;

    const updatedUser = {
        ...current,
        ...geoData,
        lastHeartbeat: Date.now(),
    };

    connectedUsers.set(user.uid, updatedUser);
    const lobbyId = userLobby.get(user.uid) ?? DEFAULT_LOBBY_ID;
    syncUserToLobby(user.uid, lobbyId);
    broadcastUserList(lobbyId);

    sendEstimates(updatedUser);
}

function sendTo({ ws }: ConnectedUser, data: unknown) {
    if (ws?.readyState === ws?.OPEN) ws.send(JSON.stringify({ type: 'update-user-pinged', data }));
}

/** Updates everyone's ping to this player, for as long as they haven't measured it. */
export function sendEstimates(user: ConnectedUser) {
    const { uid, pingLat, pingLon, ip, countryCode } = user;
    const lastKnownPings: Array<{ id: string; ping: number; countryCode: string }> = [];

    for (const [id, peer] of connectedUsers) {
        const ping = id === uid ? null : estimatePing(user, peer);
        if (ping === null) continue;
        lastKnownPings.push({ id, ping, countryCode: peer.countryCode ?? 'xx' });
        sendTo(peer, { isNewPing: true, id: uid, ping, countryCode: countryCode ?? 'xx' });
    }
    if (pingLat !== undefined) sendTo(user, { pingLat, pingLon, countryCode, ip, lastKnownPings });
}
