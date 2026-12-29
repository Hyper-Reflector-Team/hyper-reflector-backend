import axios from 'axios';
import geoip from 'fast-geoip';
import * as geolib from 'geolib';
import { IncomingMessage } from 'http';

import { connectedUsers, userLobby } from '../state';
import { ConnectedUser, EstimatePingUsersPayload, MessageContext } from '../types';
import { broadcastUserList, syncUserToLobby } from './lobby';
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

    const peerPings = getPeerPingsForUser(updatedUser);

    if (ctx.ws.uid === user.uid) {
        ctx.ws.send(
            JSON.stringify({
                type: 'update-user-pinged',
                data: { ...geoData, lastKnownPings: peerPings },
            })
        );

        for (const peer of peerPings) {
            const peerConn = connectedUsers.get(peer.id);
            if (!peerConn || !peerConn.ws) continue;

            peerConn.ws.send(
                JSON.stringify({
                    type: 'update-user-pinged',
                    data: {
                        isNewPing: true,
                        id: updatedUser.uid,
                        ping: peer.ping,
                        countryCode: updatedUser.countryCode ?? 'xx',
                        isUnstable: updatedUser.stability ?? false,
                    },
                })
            );
        }
    }
}

function getPeerPingsForUser(sourceUser: ConnectedUser) {
    const results: Array<{ id: string; ping: number; isUnstable?: boolean; countryCode?: string }> = [];

    for (const [id, targetUser] of connectedUsers.entries()) {
        if (id === sourceUser.uid) continue;

        if (
            !targetUser.pingLat ||
            !targetUser.pingLon ||
            !sourceUser.pingLat ||
            !sourceUser.pingLon
        ) {
            continue;
        }

        const distance = geolib.getDistance(
            { latitude: sourceUser.pingLat, longitude: sourceUser.pingLon },
            { latitude: targetUser.pingLat, longitude: targetUser.pingLon }
        );

        const distanceKm = distance / 1000;
        const estimatedRTT = Math.round(distanceKm / 200 + 20);

        results.push({
            id: targetUser.uid,
            ping: estimatedRTT,
            isUnstable: targetUser.stability ?? false,
            countryCode: targetUser.countryCode ?? 'xx',
        });
    }

    return results;
}

export async function handleEstimatePing(ctx: MessageContext, uid: string, data: EstimatePingUsersPayload, attempt = 1) {
    if (!data?.userB) return;

    const userAResponse = await axios.post(
        `${API_URL}/get-user-server`,
        { userUID: uid },
        {
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${serverInfo.SERVER_SECRET}`,
            },
        }
    );

    const userA = userAResponse.data;
    const userB = connectedUsers.get(data.userB.id);

    if (!userA?.pingLat || !userB?.pingLat) {
        if (attempt <= 5) {
            setTimeout(() => {
                handleEstimatePing(ctx, uid, data, attempt + 1).catch((error) => {
                    ctx.logger.error('Failed to retry ping estimate:', error.message);
                });
            }, 250);
        }
        return;
    }

    let distance = 1;
    try {
        distance = geolib.getDistance(
            { latitude: userA.pingLat, longitude: userA.pingLon },
            { latitude: userB.pingLat, longitude: userB.pingLon }
        );
    } catch (error) {
        ctx.logger.error('geolib error:', error);
    }

    const estimatedRTT = Math.round(distance / 1000 / 200 + 20);
    const existingPings = Array.isArray(userA.lastKnownPings) ? userA.lastKnownPings : [];
    const filteredPings = existingPings.filter((p: any) => p.id !== data.userB.id);
    const updatedPings = [
        ...filteredPings,
        {
            id: data.userB.id,
            ping: `${estimatedRTT}`,
            isUnstable: data.userB.stability,
        },
    ];

    const body = {
        userData: {
            lastKnownPings: updatedPings,
        },
        uid,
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
    } catch (err) {
        ctx.logger.error('Failed to update user ping:', err);
        return;
    }

    ctx.ws.send(JSON.stringify({ type: 'update-user-pinged', data: body.userData }));
}
