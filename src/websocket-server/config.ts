export const SIGNAL_PORT = Number(process.env.VNEW_SIGNAL_PORT ?? 3004);
export const DEFAULT_LOBBY_ID = process.env.VNEW_DEFAULT_LOBBY ?? 'Hyper Reflector';
export const HEARTBEAT_INTERVAL_MS = Number(process.env.VNEW_HEARTBEAT ?? 30000);
export const HEARTBEAT_TERMINATE_AFTER_MS = 90000;
export const MAX_MESSAGE_BYTES = 256 * 1024;
export const JOIN_REFUSED_CLOSE_CODE = 4001;
export const MATCH_CODE_TTL_MS = Number(process.env.VNEW_MATCH_CODE_TTL ?? 10 * 60_000);
export const GUEST_TICKET_TTL_MS = 2 * 60_000;
export const LOBBY_IDLE_TIMEOUT_MS = Number(process.env.VNEW_LOBBY_IDLE_TIMEOUT ?? 30000);
// Only set this when a reverse proxy sits in front: otherwise players can fake their address.
export const TRUST_PROXY = process.env.VNEW_TRUST_PROXY === '1';
