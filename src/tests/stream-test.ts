// Runs the websocket server against a stand-in media server.
import { ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import WebSocket from 'ws';

const { TEST_ACCOUNT } = require('../shared/mock-players');

const PORT = Number(process.env.TEST_STREAM_PORT ?? 3980);
const SETTLE_MS = 150;
const USAGE_FILE = path.join(os.tmpdir(), `hr-stream-usage-${process.pid}.json`);

type Client = { ws: WebSocket; uid: string; messages: any[] };
type Session = { path: string; kind: string; offer: string };

let failures = 0;
let nextSession = 1;
let refuseSenders = false;
let sendRate = 10_000;
const sessions = new Map<string, Session>();
const received = new Map<string, number>();
const clients: Client[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const last = (client: Client, prefix = 'stream-') => client.messages.filter((m) => m.type.startsWith(prefix)).pop();
const openOn = (matchId: string, kind: string) => [...sessions.values()].filter((s) => s.path === `match-${matchId}` && s.kind === kind);

function check(name: string, passed: boolean, detail?: unknown) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    if (!passed) failures++;
}

const media = http.createServer((req, res) => {
    const [, name, kind, id] = (req.url ?? '').split('/');
    if (req.url?.startsWith('/v3/paths/list')) {
        const sending = [...sessions.values()].filter((s) => s.kind === 'whip').map((s) => s.path);
        const items = sending.map((path) => {
            received.set(path, (received.get(path) ?? 0) + sendRate);
            const bytes = received.get(path)!;
            return { name: path, ready: true, bytesReceived: bytes, bytesSent: bytes };
        });
        return res.end(JSON.stringify({ items }));
    }
    if (req.method === 'DELETE') {
        const closed = sessions.get(id);
        sessions.delete(id);
        if (closed?.kind === 'whip') for (const [key, s] of sessions) if (s.path === closed.path) sessions.delete(key);
        return res.end();
    }
    let offer = '';
    req.on('data', (chunk) => (offer += chunk)).on('end', () => {
        if (refuseSenders && kind === 'whip') return res.writeHead(400).end('no');
        const key = String(nextSession++);
        sessions.set(key, { path: name, kind, offer });
        res.writeHead(201, { location: `/${name}/${kind}/${key}` }).end(`answer to ${offer}`);
    });
});

async function send(client: Client, payload: unknown, settle = SETTLE_MS) {
    client.ws.send(JSON.stringify(payload));
    await sleep(settle);
}

async function connect(uid: string, port = PORT, isGuest = false): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const client: Client = { ws, uid, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
    if (!isGuest) await send(client, { type: 'join', idToken: `test:${uid}`, user: { uid, lobbyId: 'Hyper Reflector' } });
    clients.push(client);
    return client;
}

const choose = (client: Client, streamMatches: boolean, allowOpponent = false) =>
    send(client, { type: 'stream-settings', streamMatches, allowOpponent });

/** Starts a match between two new players with these stream settings. */
async function match(name: string, a: [boolean, boolean], b: [boolean, boolean], port = PORT) {
    const [p1, p2] = await Promise.all([connect(`${name}-1`, port), connect(`${name}-2`, port)]);
    await Promise.all([choose(p1, ...a), choose(p2, ...b)]);
    await send(p1, { type: 'challenge', to: p2.uid });
    await send(p2, { type: 'challenge-accept', to: p1.uid });
    await send(p1, { type: 'request-match', challengerId: p1.uid, opponentId: p2.uid, gameName: 'sfiii3nr1' });
    const matchId: string = last(p1, 'match-start').matchId;
    return { p1, p2, matchId };
}

const listed = async (client: Client, matchId: string) => {
    await sleep(600);
    return last(client, 'match-list').matches.find((m: any) => m.id === matchId)?.stream;
};
const goLive = (sender: Client, matchId: string) => send(sender, { type: 'stream-publish', matchId, sdp: `offer-${sender.uid}` }, 400);

async function testConsent() {
    const offered = async (name: string, a: [boolean, boolean], b: [boolean, boolean]) => {
        const { p1, matchId } = await match(name, a, b);
        await send(p1, { type: 'stream-offer', matchId });
        return !!(await listed(p1, matchId));
    };
    const ON: [boolean, boolean] = [true, false];
    check('no stream when the opponent has not agreed', !(await offered('no-consent', ON, [false, false])));
    check('streams when the opponent allows it', await offered('allowed', ON, [false, true]));
    check('streams when both players opted in', await offered('both-on', ON, ON));
    check('allowing the opponent does not stream your own game', !(await offered('only-allow', [false, true], ON)));

    const { p1, p2, matchId } = await match('changes-mind', ON, [false, true]);
    await send(p1, { type: 'stream-offer', matchId });
    await choose(p2, false, false);
    check('taking consent back ends the stream', !(await listed(p1, matchId)));

    const other = await connect('not-playing');
    await choose(other, true, true);
    await send(other, { type: 'stream-offer', matchId });
    check('people outside the match cannot stream it', last(other)?.reason === 'not-allowed');
}

async function testWatching() {
    const { p1, p2, matchId } = await match('watch', [true, false], [true, false]);
    await send(p1, { type: 'stream-offer', matchId });
    await send(p2, { type: 'stream-offer', matchId });
    check('nobody sends before someone watches', !p1.messages.some((m) => m.type === 'stream-go') && sessions.size === 0);

    const viewer = await connect('viewer');
    await send(viewer, { type: 'stream-watch', matchId });
    check('only the first player is asked to send', last(p1).type === 'stream-go' && last(p1).height === 480 && last(p2).type !== 'stream-go');
    await goLive(p2, matchId);
    check('the backup cannot send uninvited', openOn(matchId, 'whip').length === 0);
    await goLive(p1, matchId);
    check('the sender gets its answer', last(p1).sdp === `answer to offer-${p1.uid}`);
    check('the viewer is told it is live', last(viewer).type === 'stream-live');
    await send(viewer, { type: 'stream-join', matchId, sdp: 'watching' });
    check('the viewer gets its answer', last(viewer).sdp === 'answer to watching' && openOn(matchId, 'whep').length === 1);
    check('the list shows one viewer', (await listed(p2, matchId))?.viewers === 1);

    await send(p1, { type: 'stream-watch', matchId });
    check('players cannot watch their own match', last(p1).reason === 'not-streamed');

    await send(p1, { type: 'stream-withdraw', matchId });
    check('the backup takes over', last(p2).type === 'stream-go' && last(viewer).type === 'stream-paused' && last(p1).type === 'stream-stop');
    await goLive(p2, matchId);
    check('the viewer is told to reconnect', last(viewer).type === 'stream-live' && openOn(matchId, 'whip')[0]?.offer === `offer-${p2.uid}`);
    await send(viewer, { type: 'stream-join', matchId, sdp: 'again' });

    await send(viewer, { type: 'stream-leave' });
    check('leaving closes the viewer', openOn(matchId, 'whep').length === 0 && openOn(matchId, 'whip').length === 1);
    await sleep(700);
    check('sending stops once nobody watches', last(p2).reason === 'nobody-watching' && openOn(matchId, 'whip').length === 0);
    check('it can still be watched', (await listed(viewer, matchId))?.viewers === 0);

    await send(viewer, { type: 'stream-watch', matchId });
    await goLive(p2, matchId);
    await send(viewer, { type: 'stream-join', matchId, sdp: 'back' });
    await send(p1, { type: 'matchEnd', userUID: p1.uid });
    check('the match ending ends the stream', last(viewer).type === 'stream-ended' && last(p2).reason === 'ended' && !openOn(matchId, 'whip').length);
}

async function testMockMatches() {
    const [tester, other] = [await connect(TEST_ACCOUNT), await connect('no-tester')];
    const matchId = randomUUID();
    await send(other, { type: 'stream-offer', matchId, mock: true });
    check('only test accounts can stream mock matches', last(other)?.reason === 'not-allowed');
    await send(tester, { type: 'stream-offer', matchId: `${matchId}/..`, mock: true });
    check('odd match ids are refused', last(tester)?.reason === 'not-allowed');

    await send(tester, { type: 'stream-offer', matchId, mock: true });
    await send(other, { type: 'stream-watch', matchId });
    check('nobody else can watch a mock match', last(other).reason === 'not-streamed');
    await send(tester, { type: 'stream-watch', matchId });
    await goLive(tester, matchId);
    const answer = tester.messages.find((m) => m.type === 'stream-answer');
    await send(tester, { type: 'stream-join', matchId, sdp: 'viewer-offer' });
    check('the tester sends and watches it', answer?.role === 'sender' && last(tester).role === 'viewer');
    await sleep(700);
    check('it keeps running', openOn(matchId, 'whip').length === 1 && openOn(matchId, 'whep').length === 1);
    await send(tester, { type: 'stream-withdraw', matchId });
    check('it ends with the match', openOn(matchId, 'whip').length === 0 && last(tester).type === 'stream-ended');
}

async function testTrouble() {
    const { p1, p2, matchId } = await match('trouble', [true, false], [true, false]);
    await send(p1, { type: 'stream-offer', matchId });
    await send(p2, { type: 'stream-offer', matchId });
    const viewer = await connect('trouble-viewer');
    await send(viewer, { type: 'stream-watch', matchId });
    refuseSenders = true;
    await goLive(p1, matchId);
    refuseSenders = false;
    check('a failed start moves to the backup', last(p1).reason === 'failed' && last(p2).type === 'stream-go');
    await goLive(p2, matchId);

    for (const [key, s] of sessions) if (s.path === `match-${matchId}`) sessions.delete(key);
    await sleep(500);
    check('a dropped sender with no backup ends the stream', last(p2).reason === 'lost' && last(viewer).type === 'stream-ended');

    await send(p1, { type: 'stream-offer', matchId });
    await send(viewer, { type: 'stream-watch', matchId });
    sendRate = 10_000_000;
    await goLive(p1, matchId);
    await sleep(900);
    sendRate = 10_000;
    check('sending far too much gets cut off', last(p1).reason === 'too-fast');
    await send(p1, { type: 'stream-offer', matchId });
    check('and stays off for that match', !(await listed(viewer, matchId)));
}

async function testChat() {
    const { p1, matchId } = await match('chat', [true, false], [false, true]);
    await send(p1, { type: 'stream-offer', matchId });
    const [one, two] = [await connect('chat-one'), await connect('chat-two')];
    const chats = (client: Client) => client.messages.filter((m) => m.type === 'stream-chat').map((m) => m.text);
    const count = (client: Client) => client.messages.filter((m) => m.type === 'stream-viewers').pop()?.viewers;
    await send(one, { type: 'stream-watch', matchId });
    await send(two, { type: 'stream-chat', matchId, text: 'not watching' });
    await send(p1, { type: 'stream-chat', matchId, text: 'playing' });
    check('only viewers can chat', chats(one).length === 0);

    await send(two, { type: 'stream-watch', matchId });
    check('viewers see how many are watching', count(one) === 2 && count(two) === 2);
    await send(two, { type: 'stream-chat', matchId, text: `  ${'a'.repeat(200)}` });
    await send(one, { type: 'stream-chat', matchId, text: '   ' });
    check('viewers get the message, cut to length', chats(one)[0]?.length === 120 && chats(one).length === 1 && chats(two).length === 1);
    check('it says who wrote it', one.messages.find((m) => m.type === 'stream-chat').sender.uid === 'chat-two');
    check('players do not see it', chats(p1).length === 0);

    for (let i = 0; i < 12; i++) await send(one, { type: 'stream-chat', matchId, text: `spam ${i}` }, 5);
    await sleep(SETTLE_MS);
    check('flooding is stopped', chats(two).length === 9 && one.messages.some((m) => m.type === 'stream-chat-refused'));
    await send(two, { type: 'stream-leave' });
    check('the count goes down', count(one) === 1);
    await send(one, { type: 'stream-leave' }, 600);
}

async function testLeaving() {
    const { p1, matchId } = await match('leaving', [true, false], [false, true]);
    await send(p1, { type: 'stream-offer', matchId });
    const viewer = await connect('leaving-viewer');
    await send(viewer, { type: 'stream-watch', matchId });
    await goLive(p1, matchId);
    await send(viewer, { type: 'stream-join', matchId, sdp: 'x' });
    viewer.ws.close();
    await sleep(SETTLE_MS);
    check('a viewer who disconnects is closed', openOn(matchId, 'whep').length === 0);
    p1.ws.close();
    await sleep(SETTLE_MS);
    check('a sender who disconnects is closed', openOn(matchId, 'whip').length === 0);
}

async function testLimits() {
    const [a, b, c] = await Promise.all(['one', 'two', 'three'].map((name) => match(`limit-${name}`, [true, false], [false, true])));
    for (const { p1, matchId } of [a, b, c]) await send(p1, { type: 'stream-offer', matchId });
    const viewers = await Promise.all([1, 2, 3, 4].map((n) => connect(`limit-viewer-${n}`)));
    await send(viewers[0], { type: 'stream-watch', matchId: a.matchId });
    await send(viewers[1], { type: 'stream-watch', matchId: a.matchId });
    await send(viewers[2], { type: 'stream-watch', matchId: a.matchId });
    check('a full stream refuses more viewers', last(viewers[2]).reason === 'full');
    await send(viewers[2], { type: 'stream-watch', matchId: b.matchId });
    await send(viewers[3], { type: 'stream-watch', matchId: c.matchId });
    check('only so many streams run at once', last(viewers[3]).reason === 'busy');
    await send(viewers[2], { type: 'stream-watch', matchId: a.matchId });
    await send(viewers[0], { type: 'stream-watch', matchId: b.matchId });
    check('watching another stream leaves the first', (await listed(viewers[3], a.matchId))?.viewers === 1 && (await listed(viewers[3], b.matchId))?.viewers === 2, last(viewers[3], 'match-list').matches.map((m: any) => [m.id === a.matchId ? 'a' : m.id === b.matchId ? 'b' : 'c', m.stream]));
}

async function testPriority() {
    const [a, b, c] = await Promise.all(['one', 'two', 'three'].map((name) => match(`vip-${name}`, [true, false], [false, true])));
    for (const { p1, matchId } of [a, b, c]) await send(p1, { type: 'stream-offer', matchId });
    const [first, second, vip, admin, later] = await Promise.all(['vip-first', 'vip-second', 'priority-user', 'owner', 'later-user'].map((uid) => connect(uid)));
    const watch = (client: Client, matchId = a.matchId) => send(client, { type: 'stream-watch', matchId });
    const count = (client: Client) => client.messages.filter((m) => m.type === 'stream-viewers').pop()?.viewers;
    const isIn = (client: Client) => last(client).type !== 'stream-refused';

    await watch(first);
    await goLive(a.p1, a.matchId);
    await send(first, { type: 'stream-join', matchId: a.matchId, sdp: 'first' });
    await watch(second);
    await send(second, { type: 'stream-join', matchId: a.matchId, sdp: 'second' });
    await watch(vip);
    check('a priority user takes the newest spot', isIn(vip) && last(second).reason === 'replaced' && count(first) === 2);
    check('the replaced viewer is disconnected', openOn(a.matchId, 'whep').map((s) => s.offer).join() === 'first');
    await send(second, { type: 'stream-join', matchId: a.matchId, sdp: 'sneaking back' });
    await send(second, { type: 'stream-chat', matchId: a.matchId, text: 'still here' });
    check('and cannot connect or chat any more', openOn(a.matchId, 'whep').length === 1 && !first.messages.some((m) => m.type === 'stream-chat'));
    await watch(second);
    check('they are not let back in while it is full', last(second).reason === 'full');
    await watch(vip);
    check('watching again replaces nobody', count(first) === 2 && isIn(first));

    await watch(admin);
    check('owners have priority too', isIn(admin) && last(first).reason === 'replaced' && isIn(vip));
    await watch(later);
    check('others wait for a spot', last(later).reason === 'full');
    await fetch(`http://127.0.0.1:${PORT}/internal/profile-changed`, {
        method: 'POST', headers: { Authorization: 'Bearer stub-secret' }, body: JSON.stringify({ uid: later.uid }),
    });
    await sleep(SETTLE_MS);
    await watch(later);
    check('priority works right after it is given, and never replaces priority users', isIn(later) && isIn(vip) && isIn(admin) && count(vip) === 3);
    check('nobody is told who has priority', !clients.some((client) => client.messages.some((m) => JSON.stringify(m).includes('isPriority'))));

    await watch(first, b.matchId);
    await watch(second, c.matchId);
    check('others wait when too many streams run', last(second).reason === 'busy');
    await watch(vip, c.matchId);
    check('a priority user starts one more', last(c.p1).type === 'stream-go' && isIn(first));
    const own = await match('priority-player', [true, false], [false, true]);
    await send(own.p1, { type: 'stream-offer', matchId: own.matchId });
    await watch(own.p1, own.matchId);
    check('priority users still cannot watch their own match', last(own.p1).reason === 'not-streamed');
    const refusing = await match('no-stream', [true, false], [false, false]);
    await send(refusing.p1, { type: 'stream-offer', matchId: refusing.matchId });
    await watch(vip, refusing.matchId);
    check('or a match whose players did not agree', last(vip).reason === 'not-streamed');
    for (const viewer of [first, second, vip, admin, later]) await send(viewer, { type: 'stream-leave' });
    await sleep(500);
}

async function testBudget() {
    const saved = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
    check('bandwidth is counted and saved', saved.monthBytes > 0 && saved.dayBytes === saved.monthBytes);
    const { p1, matchId } = await match('budget', [true, false], [false, true], PORT + 1);
    await send(p1, { type: 'stream-offer', matchId });
    const viewer = await connect('budget-viewer', PORT + 1);
    await send(viewer, { type: 'stream-watch', matchId });
    check('no new streams once the allowance is used', last(viewer).reason === 'limit-reached');

    const vip = await connect('priority-late', PORT + 1);
    await send(vip, { type: 'stream-watch', matchId });
    check('a priority user can still start one', last(vip).type !== 'stream-refused' && last(p1).type === 'stream-go');
    await send(viewer, { type: 'stream-watch', matchId });
    check('without letting everyone else in', last(viewer).reason === 'limit-reached');

    const off = await match('off', [true, false], [true, false], PORT + 2);
    await send(off.p1, { type: 'stream-offer', matchId: off.matchId });
    check('nothing streams unless it is switched on', off.p1.messages.find((m) => m.type === 'stream-config').enabled === false && last(off.p1).reason === 'not-allowed');
}

async function startServer(port: number, env: Record<string, string>): Promise<ChildProcess> {
    const fixtures = ['stub-keys', 'stub-login'].flatMap((name) => ['-r', path.join(__dirname, `fixtures/${name}.js`)]);
    const entry = path.join(__dirname, '../websocket-server/server.ts');
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', ...fixtures, entry], {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(port), VNEW_CHAT_COOLDOWN: '0', ...env },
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
    await new Promise<void>((resolve) => media.listen(0, '127.0.0.1', () => resolve()));
    const url = `http://127.0.0.1:${(media.address() as any).port}`;
    const env = { VNEW_MEDIA_URL: url, VNEW_MEDIA_API_URL: url, VNEW_STREAM_IDLE: '400', VNEW_STREAM_CHECK: '300', VNEW_MAX_STREAMS: '2', VNEW_MAX_STREAM_VIEWERS: '2' };
    const servers = await Promise.all([
        startServer(PORT, { ...env, VNEW_STREAMS: '1', VNEW_STREAM_USAGE_FILE: USAGE_FILE }),
        startServer(PORT + 1, { ...env, VNEW_STREAMS: '1', VNEW_STREAM_DAILY_GB: '0' }),
        startServer(PORT + 2, env),
    ]);
    try {
        await testConsent();
        await testWatching();
        await testMockMatches();
        await testTrouble();
        await testChat();
        await testLeaving();
        await testPriority();
        await testLimits();
        await testBudget();
    } finally {
        clients.forEach(({ ws }) => ws.close());
        servers.forEach((server) => server.kill());
        media.close();
        fs.rmSync(USAGE_FILE, { force: true });
    }
    console.log(failures ? `\n${failures} failed` : '\nAll passed');
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
