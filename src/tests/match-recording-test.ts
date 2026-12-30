// Runs the websocket server against a stand-in replay appliance.
import { ChildProcess, spawn } from 'child_process';
import net from 'net';
import path from 'path';
import WebSocket from 'ws';

const { verifyMatchTicket } = require('../shared/match-ticket');

const PORT = Number(process.env.TEST_RECORDING_PORT ?? 3970);
const LOBBY = 'Hyper Reflector';
const GAME = 'sfiii3nr1';
const MATCH_SECRET = 'stub-match-secret-'.repeat(2);
const SETTLE_MS = 300;

type Client = { ws: WebSocket; uid: string; messages: any[] };

let failures = 0;
let nextSession = 1798594993692;
let answerAfterMs = 0;
let requests: any[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const starts = (client: Client) => client.messages.filter((m) => m.type === 'match-start');
const lastOf = (client: Client, type: string) => client.messages.filter((m) => m.type === type).pop();

function check(name: string, passed: boolean) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
    if (!passed) failures++;
}

const appliance = net.createServer((socket) => {
    socket.on('error', () => undefined);
    socket.once('data', (data) => {
        requests.push(JSON.parse(data.toString().slice('--BEGIN--'.length, -'--END--'.length)));
        const answer = `--START--${JSON.stringify({ Code: 0, Message: '', SessionId: nextSession++ })}--END--`;
        setTimeout(() => socket.end(answer), answerAfterMs);
    });
});

async function send(client: Client, payload: unknown, settle = SETTLE_MS) {
    client.ws.send(JSON.stringify(payload));
    await sleep(settle);
}

async function connect(uid: string, port: number, isGuest = false): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const client: Client = { ws, uid, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    if (!isGuest) await send(client, { type: 'join', idToken: `test:${uid}`, user: { uid, userName: uid, accountElo: 1200, lobbyId: LOBBY } });
    return client;
}

async function challenge(a: Client, b: Client, options = {}, settle?: number) {
    await send(a, { type: 'webrtc-ping-offer', from: a.uid, to: b.uid, offer: {} });
    await send(b, { type: 'webrtc-ping-answer', from: b.uid, to: a.uid, answer: {} });
    await send(a, { type: 'request-match', challengerId: a.uid, opponentId: b.uid, gameName: GAME, ...options }, settle);
}

async function byCode(host: Client, joiner: Client) {
    await send(host, { type: 'code-create', gameName: GAME });
    await send(joiner, { type: 'code-join', code: lastOf(host, 'code-created').code });
}

async function queue(players: Client[]) {
    for (const { ws, uid } of players) {
        const stateToUpdate = { key: 'isRankQueued', value: true };
        ws.send(JSON.stringify({ type: 'updateSocketState', data: { uid, lobbyId: LOBBY, stateToUpdate, rankQueueGameName: GAME } }));
    }
    await sleep(SETTLE_MS);
    return lastOf(players[0], 'rank-queue-pending')?.matchId;
}

async function finish(players: Client[]) {
    players.forEach(({ ws }) => ws.close());
    await sleep(SETTLE_MS);
    requests = [];
    answerAfterMs = 0;
}

function sharesRecording(a: Client, b: Client) {
    const [first, second] = [a, b].map((client) => starts(client)[0]);
    const ids = [first, second].map((start) => verifyMatchTicket(start?.ticket, MATCH_SECRET)?.replayId);
    return (
        starts(a).length === 1 && starts(b).length === 1 && requests.length === 1 &&
        !!first.replay?.sessionId && first.replay.sessionId === second.replay?.sessionId && first.replay.port === 7002 &&
        ids.every((id) => id === first.replay.sessionId)
    );
}

const pairOf = (name: string, port = PORT) => Promise.all([connect(`${name}-a`, port), connect(`${name}-b`, port)]);

async function testRecorded() {
    let [a, b] = await pairOf('challenge');
    await challenge(a, b, { preferredSlot: 1 });
    check('a challenge gives both players the same recording', sharesRecording(a, b));
    check('names are sent in player order', requests[0]?.PlayerNames.join() === 'challenge-b,challenge-a');
    await finish([a, b]);

    [a, b] = await pairOf('code');
    await byCode(a, b);
    check('a match code gives both players the same recording', sharesRecording(a, b));
    await finish([a, b]);

    [a, b] = await pairOf('ranked');
    const matchId = await queue([a, b]);
    answerAfterMs = 200;
    for (const player of [a, b, a, b]) player.ws.send(JSON.stringify({ type: 'rank-queue-accept', matchId, uid: player.uid }));
    await sleep(700);
    check('a ranked match starts once, even when accepted repeatedly', starts(a).length === 1 && starts(b).length === 1);
    check('ranked players get the same recording', starts(a)[0]?.replay?.sessionId > 0 && starts(a)[0].replay.sessionId === starts(b)[0]?.replay?.sessionId);
    await finish([a, b]);
}

async function testNotRecorded() {
    let [a, b] = await pairOf('other-game');
    await challenge(a, b, { gameName: 'kof98' });
    check('other games start without a recording', starts(a).length === 1 && starts(b)[0]?.replay === null && !requests.length);
    await finish([a, b]);

    [a, b] = await Promise.all([connect('guest-host', PORT, true), connect('guest-friend', PORT)]);
    await byCode(a, b);
    check('matches with guests are not recorded', starts(a).length === 1 && starts(b)[0]?.replay === null && !requests.length);
    await finish([a, b]);

    [a, b] = await pairOf('switched-off', PORT + 1);
    await challenge(a, b);
    check('nothing is recorded unless it is switched on', starts(a).length === 1 && starts(b)[0]?.replay === null && !requests.length);
    await finish([a, b]);
}

async function testLeaving() {
    let [a, b] = await pairOf('leaver');
    const matchId = await queue([a, b]);
    answerAfterMs = 600;
    for (const player of [a, b]) player.ws.send(JSON.stringify({ type: 'rank-queue-accept', matchId, uid: player.uid }));
    await sleep(200);
    b.ws.close();
    await sleep(900);
    check('leaving a ranked match as it starts tells the other player', !starts(a).length && !!lastOf(a, 'rank-queue-cancelled'));
    await finish([a]);

    [a, b] = await pairOf('code-leaver');
    await send(a, { type: 'code-create', gameName: GAME });
    answerAfterMs = 600;
    await send(b, { type: 'code-join', code: lastOf(a, 'code-created').code }, 200);
    a.ws.close();
    await sleep(900);
    check('leaving a code match as it starts tells the other player', !starts(b).length && !!lastOf(b, 'code-error'));
    await finish([b]);
}

async function testApplianceTrouble() {
    let [a, b] = await pairOf('hangs');
    answerAfterMs = 5_000;
    await challenge(a, b, {}, 1_500);
    check('a match starts when the appliance hangs', starts(a).length === 1 && starts(b)[0]?.replay === null);
    await finish([a, b]);

    appliance.close();
    [a, b] = await pairOf('down');
    await challenge(a, b);
    check('a match starts when the appliance is down', starts(a).length === 1 && starts(b)[0]?.replay === null);
    await finish([a, b]);
}

async function startServer(port: number, env: Record<string, string>): Promise<ChildProcess> {
    const fixtures = ['stub-keys', 'stub-login'].flatMap((name) => ['-r', path.join(__dirname, `fixtures/${name}.js`)]);
    const entry = path.join(__dirname, '../websocket-server/server.ts');
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', ...fixtures, entry], {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(port), ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 30_000);
        const onData = (data: Buffer) => {
            output += data.toString();
            if (!output.includes('listening on port')) return;
            clearTimeout(timer);
            resolve();
        };
        child.stdout!.on('data', onData);
        child.stderr!.on('data', onData);
        child.once('exit', (code) => reject(new Error(`Server exited with ${code}:\n${output}`)));
    });
    return child;
}

async function main() {
    await new Promise<void>((resolve) => appliance.listen(0, '127.0.0.1', () => resolve()));
    const env = { VNEW_REPLAY_SESSION_PORT: String((appliance.address() as net.AddressInfo).port) };
    const servers = await Promise.all([startServer(PORT, { ...env, VNEW_RECORD_MATCHES: '1' }), startServer(PORT + 1, env)]);
    try {
        await testRecorded();
        await testNotRecorded();
        await testLeaving();
        await testApplianceTrouble();
    } finally {
        servers.forEach((server) => server.kill());
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
