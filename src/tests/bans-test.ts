// Runs the websocket server against a stand-in API that hands out roles, mutes and bans.
import { ChildProcess, spawn } from 'child_process';
import http from 'http';
import path from 'path';
import WebSocket from 'ws';

const PORT = Number(process.env.TEST_BANS_PORT ?? 3920);
const LOBBY = 'Hyper Reflector';
const SETTLE_MS = 200;
const BANNED = 4003;
const DAY_MS = 24 * 60 * 60_000;
const STAFF: Record<string, string> = { mod: 'moderator', 'mod-2': 'moderator' };

type Client = { ws: WebSocket; uid: string; messages: any[]; closeCode?: number };

let failures = 0;
const changes = new Map<string, any>();
const deletions: any[] = [];
const clients: Client[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const last = (client: Client, type: string) => client.messages.filter((m) => m.type === type).pop();
const punishment = (more = {}) => ({ reason: 'cheating', at: Date.now(), until: Date.now() + 7 * DAY_MS, byName: 'Mod', ...more });

function check(name: string, passed: boolean, detail?: unknown) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    if (!passed) failures++;
}

const api = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if (req.url === '/log-deleted-message') deletions.push(body);
    const uid = body.userUID;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ uid, userName: uid, role: STAFF[uid] ?? 'user', mute: null, ban: null, ...changes.get(uid) }));
});

async function send(client: Client, payload: unknown) {
    client.ws.send(JSON.stringify(payload));
    await sleep(SETTLE_MS);
}

async function open(address: string): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { 'x-forwarded-for': address } });
    const client: Client = { ws, uid: '', messages: [] };
    clients.push(client);
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    ws.on('close', (code) => (client.closeCode = code));
    await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
    return client;
}

async function login(uid: string, address: string) {
    const client = await open(address);
    client.uid = uid;
    await send(client, { type: 'join', idToken: `test:${uid}`, user: { uid, lobbyId: LOBBY } });
    return client;
}

/** What the API does after a change: save it, then tell the websocket server. */
async function change(uid: string, rights: any) {
    changes.set(uid, { ...changes.get(uid), ...rights });
    await fetch(`http://127.0.0.1:${PORT}/internal/profile-changed`, {
        method: 'POST',
        headers: { Authorization: 'Bearer stub-secret' },
        body: JSON.stringify({ uid }),
    });
    await sleep(SETTLE_MS);
}

const isOut = (client: Client) => client.closeCode === BANNED && !!last(client, 'banned') && !last(client, 'connected-users');
const isIn = (client: Client) => !client.closeCode && !!last(client, 'connected-users');
const say = (client: Client, message: string, messageId = `${client.uid}-${message}`) =>
    send(client, { type: 'sendMessage', message, messageId, sender: { lobbyId: LOBBY } });
const heard = (client: Client, message: string) => client.messages.filter((m) => m.type === 'getRoomMessage' && m.message === message);

async function testBan() {
    const [cheater, rival, watcher] = [await login('cheater', '10.0.0.1'), await login('rival', '10.0.0.2'), await login('watcher', '10.0.0.3')];
    await send(cheater, { type: 'challenge', to: 'rival' });
    await send(rival, { type: 'challenge-accept', to: 'cheater' });
    await send(cheater, { type: 'request-match', challengerId: 'cheater', opponentId: 'rival', gameName: 'sfiii3nr1' });
    check('they are in a match', last(watcher, 'match-list')?.matches.length === 1);

    await change('cheater', { ban: punishment() });
    const notice = last(cheater, 'banned');
    check('a ban disconnects them right away', cheater.closeCode === BANNED && notice?.reason === 'cheating' && notice.until > Date.now());
    check('without naming who did it', !JSON.stringify(notice).includes('Mod'));
    check('their match ends', last(watcher, 'match-list')?.matches.length === 0);
    check('they leave the lobby', !last(watcher, 'connected-users').users.some((user: any) => user.uid === 'cheater'));
    check('they cannot log in from anywhere', isOut(await login('cheater', '10.0.0.9')));

    const second = await login('new-account', '10.0.0.1');
    check('a new account from their address waits', isOut(second) && last(second, 'banned').isNetwork === true);
    check('for a day at most', last(second, 'banned').until <= Date.now() + DAY_MS);
    const guest = await open('10.0.0.1');
    await send(guest, { type: 'code-create', gameName: 'sfiii3nr1' });
    check('guests from there cannot make a code', last(guest, 'code-error')?.reason === 'blocked');
    check('other addresses are not affected', isIn(await login('bystander', '10.0.0.4')) && isIn(watcher));
    check('moderators and owners still get in from there', isIn(await login('mod', '10.0.0.1')) && isIn(await login('owner', '10.0.0.1')));

    await change('cheater', { ban: null });
    check('lifting it lets them and their address back in', isIn(await login('cheater', '10.0.0.1')) && isIn(await login('new-account', '10.0.0.1')));
}

async function testBanTiming() {
    const offline = await login('offline', '10.0.1.1');
    offline.ws.close();
    await sleep(SETTLE_MS);
    await change('offline', { ban: punishment() });
    check('banning someone offline blocks their last address', isOut(await login('offline-alt', '10.0.1.1')));

    changes.set('old-ban', { ban: punishment({ at: Date.now() - 2 * DAY_MS }) });
    check('an older ban still counts', isOut(await login('old-ban', '10.0.1.2')));
    check('but no longer blocks the address', isIn(await login('housemate', '10.0.1.2')));

    changes.set('short', { ban: punishment({ until: Date.now() + 1200 }) });
    check('a ban about to end still counts', isOut(await login('short', '10.0.1.3')));
    await sleep(1200);
    changes.set('short', { ban: null });
    check('and is over on time', isIn(await login('short', '10.0.1.3')) && isIn(await login('short-alt', '10.0.1.3')));

    const stubborn = await login('stubborn', '10.0.1.4');
    const witness = await login('witness', '10.0.1.5');
    stubborn.ws.close = () => undefined;
    void change('stubborn', { ban: punishment() });
    for (let i = 0; i < 20; i++) {
        if (stubborn.ws.readyState === WebSocket.OPEN) stubborn.ws.send(JSON.stringify({ type: 'sendMessage', message: 'still here', sender: {} }));
        await sleep(20);
    }
    const count = heard(witness, 'still here').length;
    await sleep(300);
    check('nothing gets through after the ban', heard(witness, 'still here').length === count && !!last(stubborn, 'banned'));
}

async function testMute() {
    const [loud, listener] = [await login('loud', '10.0.2.1'), await login('listener', '10.0.2.2')];
    check('everyone learns their own role', last(loud, 'rights')?.role === 'user' && last(loud, 'rights').mute === null);
    await change('loud', { mute: punishment({ reason: 'spam' }) });
    check('a muted player is told', last(loud, 'rights').mute.reason === 'spam' && !last(loud, 'rights').mute.byName);
    await say(loud, 'can you hear me');
    check('their messages go nowhere', !heard(listener, 'can you hear me').length && last(loud, 'muted')?.reason === 'spam');
    check('they stay online', isIn(loud));
    loud.ws.close();
    await sleep(SETTLE_MS);
    const again = await login('loud', '10.0.2.1');
    await say(again, 'and now');
    check('logging in again does not help', !heard(listener, 'and now').length);
    await change('loud', { mute: punishment({ until: Date.now() + 500 }) });
    await sleep(400);
    await say(again, 'finally');
    check('it ends by itself', heard(listener, 'finally').length === 1);
    check('others are not told about mutes', !listener.messages.some((m) => m.type !== 'rights' && JSON.stringify(m).includes('"mute"')));
}

async function testModerators() {
    const [mod, mod2, author, reader] = [
        await login('mod', '10.0.3.1'), await login('mod-2', '10.0.3.2'), await login('author', '10.0.3.3'), await login('reader', '10.0.3.4'),
    ];
    const listed = last(reader, 'connected-users').users;
    check('everyone sees who moderates', listed.find((u: any) => u.uid === 'mod').isModerator === true && !listed.some((u: any) => 'role' in u));
    check('moderators learn their role', last(mod, 'rights')?.role === 'moderator');

    const remove = (client: Client, messageId: string) => send(client, { type: 'delete-message', lobbyId: LOBBY, messageId });
    await say(author, 'rude', 'm1');
    await remove(reader, 'm1');
    check('players cannot delete messages', !last(reader, 'message-deleted'));
    await remove(mod, 'm1');
    check('moderators can, for everyone', last(reader, 'message-deleted')?.messageId === 'm1' && last(author, 'message-deleted')?.messageId === 'm1');
    check('it is logged with the text', deletions.length === 1 && deletions[0].text === 'rude' && deletions[0].targetUid === 'author' && deletions[0].byUid === 'mod');

    await say(mod2, 'mod talk', 'm2');
    await remove(mod, 'm2');
    check("but not another moderator's", last(reader, 'message-deleted').messageId === 'm1');
    await say(author, 'copycat', 'm2');
    const copy = heard(reader, 'copycat')[0];
    check('a reused message id gets replaced', !!copy && copy.id !== 'm2');

    STAFF.mod = 'user';
    await change('mod', {});
    check('losing the role works right away', last(mod, 'rights').role === 'user' && !last(reader, 'connected-users').users.find((u: any) => u.uid === 'mod').isModerator);
    await remove(mod, copy.id);
    check('and takes the tools away', last(reader, 'message-deleted').messageId === 'm1');
    STAFF.mod = 'moderator';
}

async function startServer(apiPort: number): Promise<ChildProcess> {
    const fixtures = ['stub-keys', 'stub-login'].flatMap((name) => ['-r', path.join(__dirname, `fixtures/${name}.js`)]);
    const entry = path.join(__dirname, '../websocket-server/server.ts');
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', ...fixtures, entry], {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(PORT), VNEW_TRUST_PROXY: '1', VNEW_CHAT_COOLDOWN: '0', TEST_KEYS_API_PORT: String(apiPort) },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
        const onData = (data: Buffer) => {
            output += data;
            if (output.includes('listening on port')) resolve();
        };
        child.stdout!.on('data', onData);
        child.stderr!.on('data', onData);
        child.once('exit', (code) => reject(new Error(`Server exited with ${code}:\n${output}`)));
    });
    return child;
}

async function main() {
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
    const server = await startServer((api.address() as any).port);
    try {
        await testBan();
        await testBanTiming();
        await testMute();
        await testModerators();
    } finally {
        clients.forEach(({ ws }) => ws.terminate());
        server.kill();
        api.close();
    }
    console.log(failures ? `\n${failures} failed` : '\nAll passed');
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
