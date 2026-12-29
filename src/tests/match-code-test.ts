// Pass --punch to also run the hole punch, with the hole puncher running on stub keys:
//   node -r ./src/tests/fixtures/stub-keys.js src/util-servers/run.js holepunch
import { ChildProcess, spawn } from 'child_process';
import dgram from 'dgram';
import path from 'path';
import WebSocket from 'ws';

import { addressKey, createRateLimiter } from '../websocket-server/services/rate-limit';

const { verifyMatchTicket } = require('../shared/match-ticket');

const PORT = Number(process.env.TEST_CODE_PORT ?? 3996);
const SHORT_TTL_PORT = PORT + 1;
const MATCH_SECRET = 'stub-match-secret-'.repeat(2);
const GAME = 'sfiii3nr1';
const SETTLE_MS = 300;

type Client = { ws: WebSocket; uid?: string; messages: any[] };

let failures = 0;
let nextAddress = 10;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const freshAddress = () => `127.0.0.${nextAddress++}`;
const ofType = (client: Client, type: string) => client.messages.filter((m) => m.type === type);
const lastError = (client: Client) => ofType(client, 'code-error').pop()?.reason;

function check(name: string, passed: boolean) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
    if (!passed) failures++;
}

async function send(client: Client, payload: unknown) {
    client.ws.send(JSON.stringify(payload));
    await sleep(SETTLE_MS);
}

async function guest(address = freshAddress(), port = PORT): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { localAddress: address });
    const client: Client = { ws, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    return client;
}

async function account(uid: string, address?: string): Promise<Client> {
    const client = await guest(address);
    client.uid = uid;
    await send(client, { type: 'join', idToken: `test:${uid}`, user: { uid, userName: uid, accountElo: 1200 } });
    return client;
}

const create = (client: Client, gameName: unknown = GAME) => send(client, { type: 'code-create', gameName });
const join = (client: Client, code: unknown) => send(client, { type: 'code-join', code });
const start = (client: Client) => ofType(client, 'match-start').pop();
const codeOf = (client: Client): string => ofType(client, 'code-created').pop()?.code;
const ticketOf = (client: Client) => verifyMatchTicket(start(client)?.ticket, MATCH_SECRET);

async function pair(host: Client, joiner: Client) {
    await create(host);
    await join(joiner, codeOf(host));
}

function holdsMatchingTickets(host: Client, joiner: Client) {
    const [a, b] = [ticketOf(host), ticketOf(joiner)];
    return (
        !!a && !!b && a.matchId === b.matchId && a.uid === b.peerUid && b.uid === a.peerUid && a.slot === 0 && b.slot === 1
    );
}

async function testGuests() {
    const [host, joiner, third] = await Promise.all([guest(), guest(), guest()]);
    const watcher = await account('guest-watcher');
    await create(host);
    const code = codeOf(host);
    check('a guest gets a code', /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/.test(code));
    await join(host, code);
    check('a guest cannot join their own code', lastError(host) === 'own-code');

    watcher.messages.length = 0;
    await Promise.all([join(joiner, code.toLowerCase().replace('-', ' ')), join(third, code)]);
    check('two guests get matching tickets', holdsMatchingTickets(host, joiner) || holdsMatchingTickets(host, third));
    const loser = start(joiner) ? third : joiner;
    const winner = start(joiner) ? joiner : third;
    check('only one player can use a code', !start(loser) && lastError(loser) === 'invalid-code');
    check('guest tickets last about two minutes', ticketOf(host).exp - Date.now() < 121_000);
    check('guests are told the game', start(winner).gameName === GAME && start(winner).hasGuest === true);
    check('guest matches are not announced', !JSON.stringify(watcher.messages).includes('guest-'));

    await create(host);
    check('a player in a match cannot make a code', lastError(host) === 'in-match');
    await send(winner, { type: 'matchEnd' });
    check('the other guest hears the match ended', ofType(host, 'match-force-close').length === 1);
    await pair(host, winner);
    check('guests can play again', ofType(host, 'match-start').length === 2);
    winner.ws.close();
    await sleep(SETTLE_MS);
    check('leaving ends the match for the other guest', ofType(host, 'match-force-close').length === 2);
}

async function testGuestIsolation() {
    const watcher = await account('isolation-watcher');
    const visitor = await guest();
    await create(visitor);
    watcher.messages.length = 0;
    visitor.messages.length = 0;
    for (const payload of [
        { type: 'sendMessage', message: 'hello', sender: { uid: 'isolation-watcher' } },
        { type: 'subscribeLobby', lobbyId: 'Hyper Reflector' },
        { type: 'createLobby', lobbyId: 'guest-lobby' },
        { type: 'request-match', challengerId: 'isolation-watcher', opponentId: 'x', requestedBy: 'x' },
        { type: 'updateSocketState', data: { uid: 'isolation-watcher', stateToUpdate: { key: 'isRankQueued', value: true } } },
    ]) {
        await send(visitor, payload);
    }
    check('guests cannot reach lobbies, chat or the queue', !watcher.messages.length && !visitor.messages.length);
    await account('isolation-newcomer');
    check('guests do not receive lobby updates', !visitor.messages.length && watcher.messages.length > 0);
}

async function testAccounts() {
    const [host, joiner, visitor, watcher] = await Promise.all(
        ['code-host', 'code-joiner'].map((uid) => account(uid)).concat(guest(), account('code-watcher'))
    );
    await pair(host, joiner);
    check('two accounts can use a code', holdsMatchingTickets(host, joiner) && ticketOf(host).uid === 'code-host');
    check('account matches keep full-length tickets', ticketOf(host).exp - Date.now() > 3_600_000);
    check('account matches are not marked as guest matches', start(host).hasGuest === false);
    await send(host, { type: 'matchEnd', userUID: 'code-host' });

    const setQueued = { uid: 'code-host', lobbyId: 'Hyper Reflector', stateToUpdate: { key: 'isRankQueued', value: true }, rankQueueGameName: GAME };
    await send(host, { type: 'updateSocketState', data: setQueued });
    await pair(host, visitor);
    check('an account can play a guest', holdsMatchingTickets(host, visitor) && start(host).hasGuest === true);
    const members = ofType(watcher, 'connected-users').pop().users;
    const listed = members.find((user: any) => user.uid === 'code-host');
    check('the account shows as in a match', !!listed.currentMatchId && !listed.isRankQueued);
    await send(joiner, { type: 'updateSocketState', data: { ...setQueued, uid: 'code-joiner' } });
    check('the account left the ranked queue', !ofType(joiner, 'rank-queue-pending').length);
    visitor.ws.close();
    await sleep(SETTLE_MS);
    check('the account hears when the guest leaves', ofType(host, 'match-force-close').some((m) => m.matchId === start(host).matchId));

    await create(host);
    const oldCode = codeOf(host);
    await create(host);
    const latecomer = await guest();
    await join(latecomer, oldCode);
    check('a new code replaces the old one', lastError(latecomer) === 'invalid-code');
    await send(host, { type: 'code-cancel' });
    await join(latecomer, codeOf(host));
    check('a cancelled code stops working', ofType(latecomer, 'code-error').length === 2 && !start(latecomer));
    await create(host);
    host.ws.close();
    await sleep(SETTLE_MS);
    await join(latecomer, codeOf(host));
    check('a code stops working when its host leaves', ofType(latecomer, 'code-error').length === 3 && !start(latecomer));
}

async function testLimits() {
    const address = freshAddress();
    const guesser = await guest(address);
    for (const code of ['AAAA-AAAA', '', null, { a: 1 }, 5, undefined, '__proto__', 'x'.repeat(5000), 'B', 'C']) await join(guesser, code);
    check('wrong codes are refused', ofType(guesser, 'code-error').every((m) => m.reason === 'invalid-code'));
    const host = await guest();
    await create(host);
    await join(guesser, codeOf(host));
    check('the 11th try is blocked even with the right code', lastError(guesser) === 'rate-limited' && !start(guesser));
    const reconnected = await guest(address);
    await join(reconnected, codeOf(host));
    check('reconnecting does not reset the limit', lastError(reconnected) === 'rate-limited');
    const member = await account('same-address', address);
    await join(member, codeOf(host));
    check('an account on the same address is not affected', !!start(member));

    const maker = await guest();
    for (let i = 0; i < 6; i++) await create(maker);
    check('the 6th new code is refused', ofType(maker, 'code-created').length === 5 && lastError(maker) === 'rate-limited');

    const shared = freshAddress();
    const crowd = await Promise.all(Array.from({ length: 5 }, () => guest(shared)));
    for (const client of crowd) await create(client);
    check('four guests fit on one address', crowd.filter(codeOf).length === 4 && lastError(crowd[4]) === 'busy');
    crowd[0].ws.close();
    await sleep(SETTLE_MS);
    await create(crowd[4]);
    check('a guest leaving makes room', !!codeOf(crowd[4]));

    const cheat = await guest();
    for (const gameName of ['--lua evil.lua', '../x', '', null, { a: 1 }, 'a'.repeat(33)]) await create(cheat, gameName);
    check('odd game names are refused', ofType(cheat, 'code-error').filter((m) => m.reason === 'invalid-game').length === 6);
}

async function testExpiry() {
    const [host, joiner] = await Promise.all([guest(undefined, SHORT_TTL_PORT), guest(undefined, SHORT_TTL_PORT)]);
    await create(host);
    await sleep(1000);
    await join(joiner, codeOf(host));
    check('codes expire', ofType(host, 'code-expired').length === 1 && lastError(joiner) === 'invalid-code');
}

function testLimiter() {
    const limiter = createRateLimiter(2, 1000);
    limiter.hit('a', 0);
    limiter.hit('a', 900);
    check('the limiter blocks for a full window', limiter.isBlocked('a', 1800) && !limiter.isBlocked('a', 1900));
    check('the limiter keeps players apart', !limiter.isBlocked('b', 900));
    check('IPv4 addresses match however they are written', addressKey('::ffff:1.2.3.4') === addressKey('1.2.3.4'));
    check('one IPv6 network counts as one address', addressKey('2001:db8:1:2::5') === addressKey('2001:0db8:1:2:a:b:c:d'));
    check('different IPv6 networks count separately', addressKey('2001:db8:1:2::5') !== addressKey('2001:db8:1:3::5'));
}

function punch(ticket: string): Promise<any> {
    return new Promise((resolve) => {
        const socket = dgram.createSocket('udp4');
        const finish = (value: any) => {
            clearInterval(timer);
            clearTimeout(timeout);
            socket.close();
            resolve(value);
        };
        const request = () => socket.send(JSON.stringify({ ticket, kill: false }), 33334, '127.0.0.1');
        const timer = setInterval(request, 1000);
        const timeout = setTimeout(() => finish(null), 10_000);
        socket.on('message', (raw) => {
            const reply = JSON.parse(raw.toString());
            if (reply.peer) finish(reply.peer);
        });
        request();
    });
}

async function testHolePunch() {
    const [host, joiner] = await Promise.all([guest(), guest()]);
    await pair(host, joiner);
    const peers = await Promise.all([punch(start(host).ticket), punch(start(joiner).ticket)]);
    check('guests get through the hole puncher', peers[0]?.uid === ticketOf(joiner).uid && peers[1]?.uid === ticketOf(host).uid);
}

async function startServer(port: number, env: Record<string, string> = {}): Promise<ChildProcess> {
    const fixtures = ['stub-keys.js', 'stub-login.js'].flatMap((file) => ['-r', path.join(__dirname, 'fixtures', file)]);
    const entry = process.env.TEST_SERVER_ENTRY ?? path.join(__dirname, '../websocket-server/server.ts');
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
    testLimiter();
    const servers = await Promise.all([startServer(PORT), startServer(SHORT_TTL_PORT, { VNEW_MATCH_CODE_TTL: '700' })]);
    try {
        await testGuests();
        await testGuestIsolation();
        await testAccounts();
        await Promise.all([testLimits(), testExpiry()]);
        if (process.argv.includes('--punch')) await testHolePunch();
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
