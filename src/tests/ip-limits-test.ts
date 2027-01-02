// Runs the websocket server with the real per-IP limits. Each player gets an address through the proxy header.
import { ChildProcess, spawn } from 'child_process';
import path from 'path';
import WebSocket from 'ws';

const PORT = Number(process.env.TEST_LIMITS_PORT ?? 3930);
const DIRECT_PORT = PORT + 1;
const SETTLE_MS = 150;
const RATE_LIMITED = 4029;

type Client = { ws: WebSocket; uid: string; messages: any[]; closeCode?: number };

let failures = 0;
const clients: Client[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const repeat = <T>(count: number, make: (index: number) => T) => Array.from({ length: count }, (_, index) => make(index));
const last = (client: Client, prefix = 'stream-') => client.messages.filter((m) => m.type.startsWith(prefix)).pop();
const isLimited = (client: Client) => client.closeCode === RATE_LIMITED;

function check(name: string, passed: boolean, detail?: unknown) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    if (!passed) failures++;
}

async function send(client: Client, payload: unknown, settle = SETTLE_MS) {
    client.ws.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
    if (settle) await sleep(settle);
}

async function open(forwardedFor: string, port = PORT): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-forwarded-for': forwardedFor } });
    const client: Client = { ws, uid: '', messages: [] };
    clients.push(client);
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    ws.on('close', (code) => (client.closeCode = code));
    ws.on('error', () => undefined);
    await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
    return client;
}

async function login(uid: string, address: string, token = `test:${uid}`) {
    const client = await open(address);
    client.uid = uid;
    await send(client, { type: 'join', idToken: token, user: { uid, lobbyId: 'Hyper Reflector' } }, 250);
    return client;
}

async function close(...closing: Client[]) {
    closing.forEach(({ ws }) => ws.close());
    await sleep(SETTLE_MS);
}

async function testConnections() {
    const opened = await Promise.all(repeat(21, () => open('10.0.0.1')));
    await sleep(SETTLE_MS);
    check('20 connections fit, the next is refused', opened.filter(isLimited).length === 1);
    const other = await open('10.0.0.2');
    await sleep(SETTLE_MS);
    check('other addresses are not affected', !isLimited(other));

    const faked = await open('1.2.3.4, 10.0.0.1');
    await sleep(SETTLE_MS);
    check('a faked address in the header does not help', isLimited(faked));
    await close(opened.find((client) => !isLimited(client))!);
    const next = await open('10.0.0.1');
    await sleep(SETTLE_MS);
    check('closing one makes room', !isLimited(next));

    const network = await Promise.all(repeat(21, (i) => open(`2001:db8:1:2::${i + 1}`)));
    await sleep(SETTLE_MS);
    check('one IPv6 network counts as one address', network.filter(isLimited).length === 1);

    const direct = await Promise.all(repeat(21, (i) => open(`10.9.9.${i}`, DIRECT_PORT)));
    await sleep(SETTLE_MS);
    check('without a proxy the header is ignored', direct.filter(isLimited).length === 1);

    const quick: Client[] = [];
    for (let i = 0; i < 31; i++) {
        quick.push(await open('10.0.0.3'));
        quick[i].ws.close();
        await sleep(10);
    }
    await sleep(SETTLE_MS);
    check('30 new connections a minute fit, the next is refused', quick.filter(isLimited).length === 1 && isLimited(quick[30]));
}

async function testPriorityConnections() {
    const priority = await login('priority-home', '10.0.1.1');
    const others = await Promise.all(repeat(40, () => open('10.0.1.1')));
    await sleep(SETTLE_MS);
    check('a priority user doubles it, but it still ends', others.filter(isLimited).length === 1, others.filter(isLimited).length);
    await close(priority);
    const later = await open('10.0.1.1');
    await sleep(SETTLE_MS);
    check('only while they are logged in', isLimited(later));
}

async function testLogins() {
    for (let i = 0; i < 10; i++) await login('someone', '10.0.2.1', '');
    const refused = await login('honest', '10.0.2.1');
    check('after 10 failed logins the address waits', isLimited(refused) && !last(refused, 'connected-users'));
    const other = await login('honest', '10.0.2.2');
    check('other addresses can still log in', !!last(other, 'connected-users'));
}

async function testMessages() {
    const flooder = await login('flooder', '10.0.3.1');
    const neighbour = await login('neighbour', '10.0.3.1');
    const other = await login('bystander', '10.0.3.2');
    const errors = (client: Client) => client.messages.filter((m) => m.type === 'error').length;
    for (let i = 0; i < 1100; i++) void send(flooder, 'not json', 0);
    await sleep(500);
    check('messages past 1000 are ignored', errors(flooder) >= 990 && errors(flooder) <= 1000 && !flooder.closeCode, errors(flooder));
    await send(neighbour, 'not json');
    await send(other, 'not json');
    check('for the whole address, not for others', errors(neighbour) === 0 && errors(other) === 1);
    for (let i = 0; i < 2100; i++) void send(flooder, 'not json', 0);
    await sleep(500);
    check('carrying on closes the connection', isLimited(flooder) && !isLimited(neighbour));

    const vip = await login('priority-chatty', '10.0.3.3');
    for (let i = 0; i < 2100; i++) void send(vip, 'not json', 0);
    await sleep(500);
    check('priority users get 2000', errors(vip) >= 1990 && errors(vip) <= 2000, errors(vip));
}

async function testChatAndLobbies() {
    const [one, two] = [await login('chat-one', '10.0.4.1'), await login('chat-two', '10.0.4.1')];
    const other = await login('chat-other', '10.0.4.2');
    const vip = await login('priority-chat', '10.0.4.3');
    const say = async (client: Client, count: number) => {
        for (let i = 0; i < count; i++) await send(client, { type: 'sendMessage', message: `${client.uid} ${i}`, sender: {} }, 5);
        await sleep(SETTLE_MS);
    };
    const heard = (uid: string) => other.messages.filter((m) => m.type === 'getRoomMessage' && m.message.startsWith(uid)).length;
    await say(one, 10);
    await say(two, 10);
    check('accounts at one address share 15 chat messages', heard('chat-one') === 10 && heard('chat-two') === 5);
    check('and are told to slow down', last(two, 'rate-limited')?.action === 'chat' && !last(one, 'rate-limited'));
    await say(vip, 35);
    check('priority users get 30', heard('priority-chat') === 30, heard('priority-chat'));

    const create = async (client: Client, count: number) => {
        for (let i = 0; i < count; i++) await send(client, { type: 'createLobby', lobbyId: `${client.uid} room ${i}`, pass: '' }, 10);
        await sleep(SETTLE_MS);
        return client.messages.filter((m) => m.type === 'lobby-joined').length;
    };
    const created = [await create(one, 12), await create(vip, 22)];
    check('10 new lobbies fit, or 20 with priority', created.join() === '10,20', created);
    check('and the player is told', last(one, 'rate-limited')?.action === 'new-lobby');
}

async function testStreams() {
    const [p1, p2] = [await login('stream-1', '10.0.5.1'), await login('stream-2', '10.0.5.2')];
    for (const player of [p1, p2]) await send(player, { type: 'stream-settings', streamMatches: true, allowOpponent: true });
    await send(p1, { type: 'challenge', to: p2.uid });
    await send(p2, { type: 'challenge-accept', to: p1.uid });
    await send(p1, { type: 'request-match', challengerId: p1.uid, opponentId: p2.uid, gameName: 'sfiii3nr1' });
    const { matchId } = last(p1, 'match-start');
    await send(p1, { type: 'stream-offer', matchId });

    const watch = async (uid: string, address: string) => {
        const viewer = await login(uid, address);
        await send(viewer, { type: 'stream-watch', matchId });
        return viewer;
    };
    const isIn = (viewer: Client) => last(viewer)?.type === 'stream-viewers';
    const home: Client[] = [];
    for (let i = 0; i < 5; i++) home.push(await watch(`home-${i}`, '10.0.5.3'));
    check('4 viewers fit at one address', home.slice(0, 4).every(isIn) && last(home[4]).reason === 'network-full');
    await send(home[0], { type: 'stream-watch', matchId });
    check('watching again is fine', isIn(home[0]));
    check('others can still watch', isIn(await watch('elsewhere', '10.0.5.4')));
    const vips: Client[] = [];
    for (let i = 0; i < 5; i++) vips.push(await watch(`priority-${i}`, '10.0.5.3'));
    check('with priority 8 fit', vips.slice(0, 4).every(isIn) && last(vips[4]).reason === 'network-full', vips.map((v) => last(v)));
}

async function startServer(port: number, env: Record<string, string>): Promise<ChildProcess> {
    const fixtures = ['stub-keys', 'stub-login'].flatMap((name) => ['-r', path.join(__dirname, `fixtures/${name}.js`)]);
    const entry = path.join(__dirname, '../websocket-server/server.ts');
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', ...fixtures, entry], {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(port), VNEW_IP_LIMIT_SCALE: '1', VNEW_CHAT_COOLDOWN: '0', VNEW_STREAMS: '1', ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
        const onData = (data: Buffer) => {
            output = (output + data).slice(-5000);
            if (output.includes('listening on port')) resolve();
        };
        child.stdout!.on('data', onData);
        child.stderr!.on('data', onData);
        child.once('exit', (code) => reject(new Error(`Server exited with ${code}:\n${output}`)));
    });
    return child;
}

async function main() {
    const servers = await Promise.all([startServer(PORT, { VNEW_TRUST_PROXY: '1' }), startServer(DIRECT_PORT, { VNEW_TRUST_PROXY: '0' })]);
    try {
        await testConnections();
        await testPriorityConnections();
        await testLogins();
        await testChatAndLobbies();
        await testStreams();
        await testMessages();
    } finally {
        clients.forEach(({ ws }) => ws.terminate());
        servers.forEach((server) => server.kill());
    }
    console.log(failures ? `\n${failures} failed` : '\nAll passed');
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
