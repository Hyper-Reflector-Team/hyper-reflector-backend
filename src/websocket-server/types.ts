import { IncomingMessage } from 'http';
import WebSocket, { WebSocketServer } from 'ws';

export interface SocketUser {
    uid: string;
    email?: string;
    displayName?: string;
    userName?: string;
    /** Tells players with the same name apart. It never changes. */
    tag?: string;
    userProfilePic?: string;
    lobbyId?: string;
    winStreak?: number;
    stability?: boolean;
    mutedUsers?: string[];
    currentMatchId?: string;
    accountElo?: number;
    countryCode?: string;
    userTitle?: unknown;
    [key: string]: unknown;
}

export type SidePreferenceEntry = {
    side: 'player1' | 'player2';
    ownerUid: string;
    opponentUid: string;
    expiresAt: number;
};

export type Role = 'owner' | 'moderator' | 'user';

/** A mute or ban. It lasts until it's lifted when `until` is null. */
export type Punishment = { reason: string; until: number | null; at: number };

export type ConnectionIssue = 'loss' | 'spikes' | 'jitter';

/** Everyone in the lobby can see this. */
export type ConnectionQuality = {
    adapter: 'wifi' | 'wired' | 'unknown';
    /** Null while the connection is steady. */
    issue: ConnectionIssue | null;
    lossPercent: number;
    jitterMs: number;
};

/** A player's own connection, as their app measured it. */
export type Connection = { ms: number; quality: ConnectionQuality };

export type RelayPing = { id: string; ping: number };

export interface ConnectedUser extends SocketUser {
    ws: AugmentedWebSocket;
    joinedAt: number;
    lastHeartbeat: number;
    profileLoaded?: boolean;
    /** Never sent to other players. */
    isPriority?: boolean;
    isModerator?: boolean;
    role?: Role;
    mute?: Punishment | null;
    ip?: string;
    /** Never sent to other players. */
    connection?: Connection;
    connectionQuality?: ConnectionQuality;
    /** Where their app can be measured, at Cloudflare. */
    pingRelay?: string;
    /** Pings their app measured, by player. */
    relayPings?: Map<string, number>;
    pingLat?: number;
    pingLon?: number;
    countryCode?: string;
    lastKnownPings?: Array<{ id: string; ping: number | string; isUnstable?: boolean }>;
}

export interface LobbyMeta {
    pass?: string;
    isPrivate?: boolean;
    ownerUid?: string;
    gameName?: string;
}

export type UpdateSocketStatePayload = {
    uid: string;
    lobbyId: string;
    stateToUpdate: {
        key: string;
        value: any;
    };
    rankQueueGameName?: string;
};

export type ChallengeMessage = { type: 'challenge' | 'challenge-accept' | 'challenge-decline'; to: string; lobbyId?: string };

export type SignalMessage =
    | { type: 'join'; idToken: string; user: SocketUser; lobbyId?: string; pass?: string }
    | { type: 'updateSocketState'; data: UpdateSocketStatePayload }
    | { type: 'createLobby'; lobbyId: string; pass?: string; isPrivate?: boolean; gameName?: string }
    | { type: 'changeLobby'; newLobbyId: string; pass?: string }
    | {
          type: 'request-match';
          challengerId: string;
          opponentId: string;
          requestedBy: string;
          lobbyId?: string;
          gameName?: string;
          preferredSlot?: 0 | 1;
      }
    | { type: 'userDisconnect'; userUID?: string }
    | { type: 'sendMessage'; sender: SocketUser; message: string; messageId?: string }
    | { type: 'delete-message'; lobbyId: string; messageId: string }
    | { type: 'matchEnd'; userUID: string }
    | ChallengeMessage
    | { type: 'connection-quality'; ms: number }
    | { type: 'match-relay-address'; matchId: string; address: string }
    | { type: 'match-relay-renew'; ticket: string }
    | { type: 'relay-ping-login' }
    | { type: 'relay-ping-address'; address: string | null }
    | { type: 'relay-ping-results'; pings: RelayPing[] }
    | {
          type: 'mini-game-challenge';
          challengerId: string;
          opponentId: string;
          gameType: 'rps';
          sessionId?: string;
      }
    | {
          type: 'mini-game-choice';
          sessionId: string;
          choice: 'rock' | 'paper' | 'scissors';
          playerId: string;
      }
    | {
          type: 'mini-game-decline';
          sessionId: string;
          playerId: string;
          reason?: string;
      }
    | {
          type: 'mini-game-accept';
          sessionId: string;
          playerId: string;
      }
    | {
          type: 'mini-game-side-lock';
          ownerEntry: SidePreferenceEntry;
          opponentEntry?: SidePreferenceEntry;
      }
    | {
          type: 'match-status';
          status: 'start' | 'end';
          matchId: string;
          opponentId?: string;
          lobbyId?: string;
      }
    | { type: 'subscribeLobby'; lobbyId: string; pass?: string }
    | { type: 'unsubscribeLobby'; lobbyId: string }
    | { type: 'updateLobbyGame'; lobbyId: string; gameName: string }
    | { type: 'rank-queue-accept'; matchId: string; uid: string }
    | { type: 'rank-queue-decline'; matchId: string; uid: string }
    | { type: 'tournament-subscribe'; tournamentId: string; uid: string }
    | { type: 'tournament-unsubscribe'; tournamentId: string; uid: string }
    | { type: 'code-create'; gameName: string; direct?: boolean }
    | { type: 'code-join'; code: string; direct?: boolean }
    | { type: 'code-cancel' }
    | { type: 'spectate-request'; matchId: string; uid: string }
    | { type: 'stream-settings'; streamMatches: boolean; allowOpponent: boolean }
    | { type: 'stream-offer'; matchId: string; mock?: boolean }
    | { type: 'stream-withdraw'; matchId: string }
    | { type: 'stream-publish'; matchId: string; sdp: string }
    | { type: 'stream-watch'; matchId: string }
    | { type: 'stream-join'; matchId: string; sdp: string }
    | { type: 'stream-leave' }
    | { type: 'stream-chat'; matchId: string; text: string };

export type RankQueueEntry = {
    uid: string
    elo: number
    countryCode: string
    lastKnownPings: Array<{ id: string; ping: number | string }>
    lobbyId: string
    queuedAt: number
    gameName: string
}

export type MessageHandler = (ctx: MessageContext, message: SignalMessage) => Promise<void> | void;

export type AugmentedWebSocket = WebSocket & {
    uid?: string;
    guestUid?: string;
    /** IPv6 networks count as one address. */
    address?: string;
    isAlive?: boolean;
    /** Anything it still sends is ignored. */
    isBanned?: boolean;
};

export interface MessageContext {
    ws: AugmentedWebSocket;
    req: IncomingMessage;
    wss: WebSocketServer;
    logger: typeof console;
}
