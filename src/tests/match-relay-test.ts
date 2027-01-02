// Checks that matches only start with a way through Cloudflare, that the relay addresses reach the right
// player, and that unanswered challenges end. Test servers hand out made-up logins.
import { ChildProcess, spawn } from 'child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import WebSocket from 'ws';

const PORT = Number(process.env.TEST_RELAY_PORT ?? 3950);
const NO_RELAY_PORT = PORT + 1;
const STATUS_PORT = PORT + 2;
const STATUS_CHECK_MS = 1000;
const LOBBY = 'Hyper Reflector';
const GAME = 'sfiii3nr1';
const SETTLE_MS = 300;
const CHALLENGE_TTL_MS = 2000;
const [ADDRESS_A, ADDRESS_B] = ['104.30.148.140:64811', '104.30.148.141:50000'];

type Client = { uid: string; ws: WebSocket; messages: any[] };

let failures = 0;
let output = '';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ofType = ({ messages }: Client, type: string) => messages.filter((m) => m.type === type);
const last = (client: Client, type: string) => ofType(client, type).pop();

function check(name: string, passed: boolean, detail?: unknown) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    if (!passed) failures++;
}

async function send(client: Client, message: object) {
    client.ws.send(JSON.stringify(message));
    await sleep(SETTLE_MS);
}

async function connect(uid: string, port = PORT): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const client: Client = { uid, ws, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
    if (!uid.startsWith('guest')) await send(client, { type: 'join', idToken: `test:${uid}`, user: { uid, lobbyId: LOBBY } });
    return client;
}

const connectPair = (name: string, port?: number) => Promise.all([connect(`${name}-a`, port), connect(`${name}-b`, port)]);

async function challenge(a: Client, b: Client) {
    await send(a, { type: 'challenge', to: b.uid });
    await send(b, { type: 'challenge-accept', to: a.uid });
    await send(a, { type: 'request-match', challengerId: a.uid, opponentId: b.uid, requestedBy: a.uid, gameName: GAME });
}

async function playRanked(a: Client, b: Client) {
    for (const { uid, ws } of [a, b]) {
        const stateToUpdate = { key: 'isRankQueued', value: true };
        ws.send(JSON.stringify({ type: 'updateSocketState', data: { uid, lobbyId: LOBBY, stateToUpdate, rankQueueGameName: GAME } }));
    }
    await sleep(SETTLE_MS);
    const matchId = last(a, 'rank-queue-pending')?.matchId;
    for (const player of [a, b, a, b]) player.ws.send(JSON.stringify({ type: 'rank-queue-accept', matchId, uid: player.uid }));
    await sleep(SETTLE_MS);
}

async function playCode(host: Client, joiner: Client, hostDirect?: unknown, joinerDirect?: unknown) {
    await send(host, { type: 'code-create', gameName: GAME, direct: hostDirect });
    await send(joiner, { type: 'code-join', code: last(host, 'code-created')?.code, direct: joinerDirect });
}

function checkRelayed(name: string, a: Client, b: Client) {
    const [first, second] = [last(a, 'match-start'), last(b, 'match-start')];
    const isRelayed = !!first?.relay?.username && !!second?.relay?.username && !first.isDirect && !second.isDirect;
    check(`${name} goes through Cloudflare, with a login each`, isRelayed && first.relay.username !== second.relay.username, [first, second]);
}

async function testSwap() {
    const [a, b] = await connectPair('swap');
    const outsider = await connect('swap-outsider');
    await challenge(a, b);
    checkRelayed('a challenge', a, b);
    const { matchId, relay } = last(a, 'match-start');
    const setAddress = (client: Client, address: unknown) => send(client, { type: 'match-relay-address', matchId, address });
    await setAddress(a, ADDRESS_A);
    await setAddress(outsider, '104.30.148.9:5000');
    await setAddress(b, '192.168.1.5:5000');
    await setAddress(b, null);
    check('nothing is swapped before both have a good address', !last(a, 'match-relay-ready') && !last(b, 'match-relay-ready'));
    await setAddress(b, ADDRESS_B);
    check("each gets the other's address", last(a, 'match-relay-ready')?.address === ADDRESS_B && last(b, 'match-relay-ready')?.address === ADDRESS_A);
    await setAddress(b, ADDRESS_A);
    check('it cannot be changed later', ofType(a, 'match-relay-ready').length === 1);
    check('outsiders hear nothing', !JSON.stringify(outsider.messages).includes(ADDRESS_A) && !JSON.stringify(outsider.messages).includes('"relay"'));
    const { ticket } = last(a, 'match-start');
    for (const bad of [null, {}, 'x.y', '', last(b, 'match-start').ticket]) await send(a, { type: 'match-relay-renew', ticket: bad });
    check("a login needs the player's own ticket", !last(a, 'match-relay-login'));
    await send(a, { type: 'match-relay-renew', ticket });
    const renewed = last(a, 'match-relay-login');
    check('a running match gets a new login', renewed?.matchId === matchId && renewed.login.username !== relay.username, renewed);
    b.ws.close();
    await sleep(SETTLE_MS);
    await send(a, { type: 'match-relay-renew', ticket });
    check('even when the server thinks it is over', ofType(a, 'match-relay-login').length === 2);
    for (let i = 0; i < 16; i++) a.ws.send(JSON.stringify({ type: 'match-relay-renew', ticket }));
    await sleep(SETTLE_MS);
    check('but not without end', ofType(a, 'match-relay-login').length === 15);
}

async function testKinds() {
    const [a, b] = await connectPair('kinds');
    await playRanked(a, b);
    checkRelayed('a ranked match', a, b);
    check('accepting repeatedly starts it once', ofType(a, 'match-start').length === 1);
    await send(a, { type: 'matchEnd' });

    for (const [host, joiner] of [[true, undefined], [false, true], ['yes', 1]]) {
        await playCode(a, b, host, joiner);
        checkRelayed(`a code where not both chose direct (${host}, ${joiner})`, a, b);
        await send(a, { type: 'matchEnd' });
    }
    await playCode(a, b, true, true);
    const direct = [last(a, 'match-start'), last(b, 'match-start')];
    check('a code is direct when both chose it', direct.every((start) => start.isDirect === true && !start.relay), direct);
    await send(a, { type: 'matchEnd' });

    const guest = await connect('guest');
    await playCode(a, guest);
    check('a code with a guest is direct', last(guest, 'match-start')?.isDirect === true && !last(a, 'match-start').relay);
}

async function testPlayerLimit() {
    const [fair, heavy] = await Promise.all([connect('fair'), connect('heavy-1')]);
    await challenge(fair, heavy);
    const reasons = [last(fair, 'match-start-error')?.reason, last(heavy, 'match-start-error')?.reason];
    check('each hears whose data is used up', reasons.join() === 'relay-opponent-limit,relay-player-limit', reasons);
    await playCode(heavy, fair);
    check('the same for codes', last(heavy, 'code-error')?.reason === 'relay-player-limit' && last(fair, 'code-error')?.reason === 'relay-opponent-limit');
    await playCode(heavy, fair, true, true);
    check('they can still play directly', last(heavy, 'match-start')?.isDirect === true);
}

async function testNoRelay() {
    const [a, b] = await connectPair('down', NO_RELAY_PORT);
    await challenge(a, b);
    const errors = [last(a, 'match-start-error'), last(b, 'match-start-error')];
    check('without Cloudflare both hear why a challenge fails', errors.every((error) => error?.reason === 'relay-unavailable'), errors);
    await playRanked(a, b);
    check('the same for ranked', ofType(a, 'match-start-error').length === 2 && ofType(b, 'match-start-error').length === 2);
    await playCode(a, b);
    check('the same for codes', last(a, 'code-error')?.reason === 'relay-unavailable' && last(b, 'code-error')?.reason === 'relay-unavailable');
    check('no match started', !last(a, 'match-start') && !last(b, 'match-start'));
    await playCode(a, b, true, true);
    check('a direct code still works', last(a, 'match-start')?.isDirect === true);
}

async function testChallenges() {
    const [a, b] = await connectPair('wait');
    await send(a, { type: 'challenge', to: b.uid });
    await sleep(CHALLENGE_TTL_MS);
    const isOver = (client: Client, other: Client, reason: string) => {
        const over = last(client, 'challenge-over');
        return over?.with === other.uid && over.reason === reason;
    };
    check('an unanswered challenge ends for both', isOver(a, b, 'expired') && isOver(b, a, 'expired'));
    b.messages.length = 0;
    await send(b, { type: 'challenge-accept', to: a.uid });
    check('accepting it afterwards is too late', isOver(b, a, 'expired') && !last(a, 'challenge-accept'));

    a.messages.length = 0;
    await send(a, { type: 'challenge', to: b.uid });
    await send(b, { type: 'challenge-decline', to: a.uid });
    await sleep(CHALLENGE_TTL_MS);
    check('a declined one does not end again', !last(a, 'challenge-over') && !!last(a, 'challenge-decline'));

    await send(a, { type: 'challenge', to: b.uid });
    b.ws.close();
    await sleep(SETTLE_MS);
    check('it ends when the other player leaves', isOver(a, b, 'left'));
    a.messages.length = 0;
    await send(a, { type: 'challenge', to: b.uid });
    check('challenging someone who is gone ends at once', isOver(a, b, 'left'));
}

async function testStatus(downFile: string) {
    const a = await connect('status-a', STATUS_PORT);
    const statuses = () => ofType(a, 'relay-status').map(({ reason }) => reason).join();
    await sleep(STATUS_CHECK_MS);
    check('nothing is said while Cloudflare works', statuses() === '');

    writeFileSync(downFile, '');
    await send(a, { type: 'relay-ping-login' });
    check('everyone hears soon that it is down', statuses() === 'relay-unavailable', statuses());
    const late = await connect('status-late', STATUS_PORT);
    check('also those who join later', last(late, 'relay-status')?.reason === 'relay-unavailable');
    await sleep(STATUS_CHECK_MS * 2);
    check('it is said once', statuses() === 'relay-unavailable', statuses());

    writeFileSync(downFile, 'relay-limit');
    await sleep(STATUS_CHECK_MS * 1.5);
    check('a different reason is passed on', statuses() === 'relay-unavailable,relay-limit', statuses());
    rmSync(downFile);
    await sleep(STATUS_CHECK_MS * 1.5);
    check('everyone hears when it works again', statuses() === 'relay-unavailable,relay-limit,' && last(late, 'relay-status').reason === null, statuses());

    writeFileSync(downFile, '');
    await sleep(STATUS_CHECK_MS * 1.5);
    check('it is noticed without anyone asking', last(a, 'relay-status').reason === 'relay-unavailable');
    rmSync(downFile);
    await sleep(STATUS_CHECK_MS * 1.5);

    a.messages.length = 0;
    writeFileSync(downFile, '');
    a.ws.send(JSON.stringify({ type: 'relay-ping-login' }));
    await sleep(40);
    rmSync(downFile);
    await sleep(SETTLE_MS);
    check('a hiccup stays quiet', !!last(a, 'relay-ping-unavailable') && statuses() === '', statuses());
    const heavy = await connect('heavy-status', STATUS_PORT);
    await send(heavy, { type: 'relay-ping-login' });
    check('one player at their limit is not an outage', !!last(heavy, 'relay-ping-unavailable') && statuses() === '', statuses());
}

async function startServer(port: number, env: Record<string, string>): Promise<ChildProcess> {
    const entry = path.join(__dirname, '../websocket-server/server.ts');
    const fixtures = ['stub-keys.js', 'stub-login.js'].flatMap((file) => ['-r', path.join(__dirname, 'fixtures', file)]);
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', ...fixtures, entry], {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(port), VNEW_CHALLENGE_TTL: String(CHALLENGE_TTL_MS), ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise<void>((resolve, reject) => {
        const onData = (data: Buffer) => {
            output += data;
            if (String(data).includes('listening on port')) resolve();
        };
        child.stdout!.on('data', onData);
        child.stderr!.on('data', onData);
        child.once('exit', (code) => reject(new Error(`Server exited with ${code}:\n${output}`)));
    });
    return child;
}

async function main() {
    const folder = mkdtempSync(path.join(tmpdir(), 'relay-status-'));
    const downFile = path.join(folder, 'down');
    const servers = await Promise.all([
        startServer(PORT, {}),
        startServer(NO_RELAY_PORT, { TEST_NO_RELAY: '1' }),
        startServer(STATUS_PORT, { TEST_RELAY_DOWN_FILE: downFile, VNEW_RELAY_CHECK: String(STATUS_CHECK_MS) }),
    ]);
    try {
        // Ranked matches pair anyone who waits, so only one test per server queues.
        await Promise.all([testSwap(), testKinds(), testNoRelay(), testChallenges(), testPlayerLimit(), testStatus(downFile)]);
    } finally {
        servers.forEach((server) => server.kill());
        rmSync(folder, { recursive: true, force: true });
    }
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
