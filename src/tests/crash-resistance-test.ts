import { ChildProcess, spawn } from 'child_process';
import http from 'http';
import net from 'net';
import path from 'path';
import WebSocket from 'ws';

const SERVER_ENTRY = process.env.TEST_SERVER_ENTRY ?? path.join(__dirname, '../websocket-server/server.ts');
const API_FIXTURE = path.join(__dirname, 'fixtures/api-server.js');
const KEYS_FIXTURE = path.join(__dirname, 'fixtures/stub-keys.js');
const LOGIN_FIXTURE = path.join(__dirname, 'fixtures/stub-login.js');
const FIRST_PORT = Number(process.env.TEST_CRASH_PORT ?? 3940);
const LOBBY = 'Hyper Reflector';

type Running = { child: ChildProcess; port: number; output: () => string; crashed: () => boolean };
type Client = { ws: WebSocket; messages: any[] };

let failures = 0;
let nextPort = FIRST_PORT;
const running: ChildProcess[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name: string, passed: boolean, detail = '') {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || !detail ? '' : `\n      ${detail}`}`);
    if (!passed) failures++;
}

async function start(args: string[], env: Record<string, string>): Promise<Running> {
    const port = nextPort++;
    const child = spawn(process.execPath, args, {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(port), TEST_API_PORT: String(port), VNEW_TRUST_PROXY: '1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    running.push(child);
    let output = '';
    let exited = false;
    child.stdout!.on('data', (data) => (output += data));
    child.stderr!.on('data', (data) => (output += data));
    child.once('exit', () => (exited = true));
    for (let waited = 0; waited < 40_000 && !exited && !output.includes('listening on port'); waited += 50) {
        await sleep(50);
    }
    return { child, port, output: () => output, crashed: () => exited };
}

const startSockets = (env: Record<string, string> = {}) =>
    start(['-r', 'ts-node/register/transpile-only', '-r', KEYS_FIXTURE, '-r', LOGIN_FIXTURE, SERVER_ENTRY], env);
const startApi = (env: Record<string, string> = {}) => start(['-r', KEYS_FIXTURE, API_FIXTURE], env);

const errorLine = (server: Running) => server.output().match(/^.*Error: .*$/m)?.[0] ?? '';

async function connect(server: Running, user?: Record<string, unknown>, ip = '127.0.0.1'): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`, { headers: { 'x-forwarded-for': ip } });
    const client: Client = { ws, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    ws.on('error', () => undefined);
    if (user) ws.send(JSON.stringify({ type: 'join', idToken: `test:${user.uid || 'odd'}`, user: { userName: 'x', accountElo: 1200, lobbyId: LOBBY, ...user } }));
    await sleep(400);
    return client;
}

async function stillServes(server: Running) {
    if (server.crashed()) return false;
    try {
        const client = await connect(server, { uid: `probe-${Date.now()}` });
        return client.messages.some((m) => m.type === 'connected-users');
    } catch {
        return false;
    }
}

async function testMalformedFrame() {
    const server = await startSockets();
    const socket = net.connect(server.port, '127.0.0.1');
    socket.on('error', () => undefined);
    socket.write(
        'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
    );
    await sleep(400);
    socket.write(Buffer.from([0xff, 0x80, 0, 0, 0, 0]));
    await sleep(600);
    check('sockets: survives a malformed frame', await stillServes(server), errorLine(server));
}

async function testOversizedMessage() {
    const server = await startSockets();
    const client = await connect(server, { uid: 'big' });
    let closeCode = 0;
    client.ws.on('close', (code) => (closeCode = code));
    client.ws.send(JSON.stringify({ type: 'match-status', filler: 'x'.repeat(100_000) }));
    await sleep(500);
    check('sockets: a 100 KB message is accepted', closeCode === 0);
    client.ws.send('x'.repeat(2_000_000));
    await sleep(800);
    check('sockets: a 2 MB message closes only its sender', closeCode === 1009, `close code ${closeCode}`);
    check('sockets: survives an oversized message', await stillServes(server), errorLine(server));
}

async function testJunkCoordinates() {
    const server = await startSockets();
    await connect(server, { uid: 'junk', pingLat: 'junk', pingLon: 'junk' });
    await connect(server, { uid: 'fair' }, '24.48.0.1');
    await sleep(1000);
    const client = await connect(server, { uid: 'newcomer' }, '8.8.8.8');
    await sleep(1500);
    check('sockets: survives junk coordinates', await stillServes(server), errorLine(server));
    const pinged = client.messages.find((m) => m.type === 'update-user-pinged');
    check(
        'sockets: junk coordinates do not block pings to other players',
        pinged?.data.lastKnownPings.some((p: any) => p.id === 'fair') ?? false
    );
}

async function testPingRetryFailure() {
    let requests = 0;
    const api = http.createServer((_req, res) => {
        requests++;
        res.statusCode = requests === 1 ? 200 : 429;
        res.setHeader('Content-Type', 'application/json');
        res.end('{}');
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
    const server = await startSockets({ TEST_KEYS_API_PORT: String((api.address() as net.AddressInfo).port) });
    const client = await connect(server, { uid: 'pinger' });
    requests = 0;
    client.ws.send(JSON.stringify({ type: 'estimate-ping-users', data: { userB: { id: 'b' } } }));
    await sleep(1500);
    check('sockets: the ping retry was exercised', requests >= 2, `${requests} request(s)`);
    check('sockets: survives a failed ping retry', await stillServes(server), errorLine(server));
    api.close();
}

async function testOddMessages() {
    const server = await startSockets();
    const values = [null, 5, true, 'text', [], {}, { uid: {} }];
    const types = [
        'join', 'updateSocketState', 'createLobby', 'changeLobby', 'request-match', 'spectate-request',
        'userDisconnect', 'sendMessage', 'matchEnd', 'webrtc-ping-offer', 'peer-latency-offer', 'estimate-ping-users',
        'mini-game-challenge', 'mini-game-choice', 'mini-game-decline', 'mini-game-accept', 'mini-game-side-lock',
        'match-status', 'subscribeLobby', 'unsubscribeLobby', 'updateLobbyGame', 'rank-queue-accept',
        'rank-queue-decline', 'tournament-subscribe', 'tournament-unsubscribe', 'tournament-changed',
    ];
    const keys = [
        'user', 'data', 'uid', 'userUID', 'lobbyId', 'pass', 'message', 'sender', 'to', 'from', 'sessionId', 'matchId',
        'challengerId', 'opponentId', 'playerId', 'choice', 'ownerEntry', 'tournamentId', 'gameName', 'status',
    ];
    for (const value of values) {
        const client = await connect(server, { uid: value as any, userName: value, accountElo: value });
        client.ws.send(JSON.stringify(value));
        for (const type of types) {
            client.ws.send(JSON.stringify({ type, ...Object.fromEntries(keys.map((key) => [key, value])) }));
        }
        await sleep(300);
        client.ws.close();
        await sleep(100);
    }
    check('sockets: survives odd values in every message type', await stillServes(server), errorLine(server));
}

async function post(server: Running, url: string, body: unknown, secret?: string) {
    try {
        const res = await fetch(`http://127.0.0.1:${server.port}${url}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(3000),
        });
        return res.status;
    } catch (error: any) {
        return error.name === 'TimeoutError' ? 'no reply' : 'connection lost';
    }
}

async function testApiRoutes() {
    const idToken = 'player';
    const userEmail = 'player@test';
    const cases: Array<[string, string, unknown, number, string?]> = [
        ['profile update', '/update-user-data', { idToken, userData: { userName: 'New' } }, 200],
        ['profile update without data', '/update-user-data', { idToken }, 400],
        ['profile update with a numeric name', '/update-user-data', { idToken, userData: { userName: 5 } }, 400],
        ['profile update without a login', '/update-user-data', { idToken: 'bad', userData: {} }, 403],
        ['login', '/logged-in', { idToken, userEmail }, 200],
        ['login with a bad email value', '/logged-in', { idToken, userEmail: { a: 1 } }, 500],
        ['login without a token', '/logged-in', {}, 403],
        ['logout', '/log-out', { idToken, userEmail }, 200],
        ['logout with a bad email value', '/log-out', { idToken, userEmail: [1] }, 500],
        ['internal logout with a bad email value', '/log-out-internal', { idToken, userEmail: [1] }, 500],
        ['location update', '/update-user-ping', { uid: 'player', userData: { countryCode: 'us' } }, 200, 'stub-secret'],
        ['location update without data', '/update-user-ping', { uid: 'player' }, 200, 'stub-secret'],
        ['location update without the secret', '/update-user-ping', { uid: 'player', userData: {} }, 403],
        ['signup with a bad name', '/create-account', { idToken, name: '<b>' }, 400],
        ['match upload without a login', '/upload-match', { idToken: 'junk' }, 403],
        ['match upload without a ticket', '/upload-match', { idToken: 'player', game: 1 }, 400],
        ['server lookup', '/get-user-server', { userUID: 'player' }, 200, 'stub-secret'],
        ['server lookup when the database fails', '/get-user-server', { userUID: { a: 1 } }, 500, 'stub-secret'],
    ];
    await Promise.all(
        cases.map(async ([name, url, body, expected, secret]) => {
            const server = await startApi();
            const status = await post(server, url, body, secret);
            await sleep(200);
            check(`api: ${name} answers ${expected}`, status === expected && !server.crashed(), `got ${status} ${errorLine(server)}`);
        })
    );
}

async function testRateLimit() {
    const server = await startApi();
    const calls = (secret?: string) =>
        Promise.all(Array.from({ length: 130 }, () => post(server, '/get-user-server', { userUID: 'player' }, secret)));
    const internal = await calls('stub-secret');
    check('api: internal calls are not rate limited', internal.every((status) => status === 200));
    const outside = await calls('wrong-secret');
    check('api: 100 outside calls get through', outside.filter((status) => status === 403).length === 100);
    check('api: outside calls past the limit are refused', outside.filter((status) => status === 429).length === 30);
}

async function testMissingSecret() {
    const env = { TEST_KEYS_NO_SECRET: '1' };
    const [sockets, api] = await Promise.all([startSockets(env), startApi(env)]);
    const noMatchEnv = { TEST_KEYS_NO_MATCH_SECRET: '1' };
    const [noMatchSecret, apiNoMatchSecret] = await Promise.all([startSockets(noMatchEnv), startApi(noMatchEnv)]);
    check(
        'api: refuses to start without MATCH_SECRET',
        apiNoMatchSecret.crashed() && apiNoMatchSecret.output().includes('MATCH_SECRET')
    );
    check(
        'sockets: refuses to start without MATCH_SECRET',
        noMatchSecret.crashed() && noMatchSecret.output().includes('MATCH_SECRET')
    );
    check('sockets: refuses to start without SERVER_SECRET', sockets.crashed() && sockets.output().includes('SERVER_SECRET'));
    check('api: refuses to start without SERVER_SECRET', api.crashed() && api.output().includes('SERVER_SECRET'));
}

async function main() {
    try {
        await Promise.all([
            testMalformedFrame(), testOversizedMessage(), testJunkCoordinates(), testPingRetryFailure(), testOddMessages(), testMissingSecret(), testRateLimit(),
        ]);
        await testApiRoutes();
    } finally {
        running.forEach((child) => child.kill());
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
