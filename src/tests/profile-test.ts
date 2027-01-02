import { ChildProcess, spawn } from 'child_process';
import http from 'http';
import net from 'net';
import path from 'path';
import WebSocket from 'ws';

const PORT = Number(process.env.TEST_PROFILE_PORT ?? 3998);
const LOBBY = 'Hyper Reflector';
const SETTLE_MS = 300;

type Client = { ws: WebSocket; uid: string; messages: any[] };

let failures = 0;
const profiles = new Map<string, any>();
const offline = new Set<string>();
const slow = new Map<string, number>();

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const saved = (uid: string, extra = {}) => ({ uid, userName: `${uid}-name`, accountElo: 1300, winStreak: 2, ...extra });

function check(name: string, passed: boolean) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
    if (!passed) failures++;
}

const api = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { userUID } = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const profile = profiles.get(userUID);
    if (slow.has(userUID)) await sleep(slow.get(userUID)!);
    if (req.url !== '/get-user-server' || req.headers.authorization !== 'Bearer stub-secret') res.statusCode = 403;
    else if (offline.has(userUID)) res.statusCode = 500;
    else if (!profile) res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(profile ?? {}));
});

async function connect(uid: string, user: Record<string, unknown> = {}, waitMs = SETTLE_MS): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const client: Client = { ws, uid, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    ws.send(JSON.stringify({ type: 'join', idToken: `test:${uid}`, user: { uid, lobbyId: LOBBY, ...user } }));
    await sleep(waitMs);
    return client;
}

function seen(watcher: Client, uid: string) {
    const lists = watcher.messages.filter((m) => m.type === 'connected-users');
    return lists.pop()?.users.find((user: any) => user.uid === uid);
}

async function notify(uid: string, secret = 'stub-secret') {
    const response = await fetch(`http://127.0.0.1:${PORT}/internal/profile-changed`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ uid }),
    });
    await sleep(SETTLE_MS);
    return response.status;
}

function setQueued(client: Client, value: boolean) {
    const stateToUpdate = { key: 'isRankQueued', value };
    client.ws.send(JSON.stringify({ type: 'updateSocketState', data: { uid: client.uid, lobbyId: LOBBY, stateToUpdate } }));
}

const FAKE = {
    userName: 'Champion', displayName: 'Champion', accountElo: 3000, rpsElo: 3000, winStreak: 99, longestWinStreak: 99,
    userTitle: { title: 'Admin' }, userProfilePic: 'http://fake.test/x.png', knownAliases: ['Legend'], countryCode: 'zz',
    pingLat: 1, pingLon: 1, profileLoaded: true, currentMatchId: 'fake', isRankQueued: true,
};

async function testFakeProfiles(watcher: Client) {
    profiles.set('faker', saved('faker', { userTitle: { title: 'Contender' }, countryCode: 'us' }));
    const faker = await connect('faker', FAKE);
    const isGenuine = () => {
        const user = seen(watcher, 'faker');
        return (
            user.userName === 'faker-name' && user.accountElo === 1300 && user.winStreak === 2 && user.rpsElo === 1200 &&
            user.userTitle.title === 'Contender' && user.countryCode !== 'zz' && !user.currentMatchId && !user.isRankQueued &&
            !user.knownAliases.length && !user.displayName && !user.userProfilePic
        );
    };
    check('a fake profile sent on connecting is ignored', isGenuine());

    faker.ws.send(JSON.stringify({ type: 'updateProfile', user: FAKE }));
    for (const key of ['accountElo', 'userName', 'userTitle']) {
        const data = { uid: 'faker', lobbyId: LOBBY, stateToUpdate: { key, value: 3000 } };
        faker.ws.send(JSON.stringify({ type: 'updateSocketState', data }));
    }
    faker.ws.send(JSON.stringify({ type: 'sendMessage', message: 'hi', sender: { uid: 'faker', lobbyId: LOBBY, ...FAKE } }));
    await notify('faker');
    check('a fake profile sent later is ignored', isGenuine());
    check('chat uses the saved name', watcher.messages.find((m) => m.type === 'getRoomMessage')?.sender.userName === 'faker-name');
    faker.ws.close();
}

async function testClientFields(watcher: Client) {
    profiles.set('pinger', saved('pinger'));
    const lastKnownPings = [{ id: 'a', ping: 40, extra: 'x' }, null, 5, { id: 5, ping: 1 }, { id: 'b', ping: { a: 1 } }];
    const pinger = await connect('pinger', { stability: 'yes', lastKnownPings });
    const user = seen(watcher, 'pinger');
    check('measured pings are kept and tidied', JSON.stringify(user.lastKnownPings) === '[{"id":"a","ping":40}]');
    check('connection stability must be true or false', user.stability === false);
    pinger.ws.close();
}

async function testReload(watcher: Client) {
    profiles.set('climber', saved('climber'));
    profiles.set('rival', saved('rival', { accountElo: 1700 }));
    const climber = await connect('climber');
    setQueued(climber, true);
    await sleep(SETTLE_MS);
    profiles.set('climber', saved('climber', { tag: '4821', accountElo: 1650, winStreak: 3, userName: 'renamed' }));
    check('a reload needs the server secret', (await notify('climber', 'wrong')) === 403 && seen(watcher, 'climber').accountElo === 1300);
    await notify('climber');
    const user = seen(watcher, 'climber');
    check('changes show up live', user.accountElo === 1650 && user.winStreak === 3 && user.userName === 'renamed' && user.tag === '4821');
    check('a reload keeps the player queued', user.isRankQueued === true);
    const rival = await connect('rival');
    setQueued(rival, true);
    await sleep(SETTLE_MS);
    const pending = rival.messages.find((m) => m.type === 'rank-queue-pending');
    check('ranked uses the new Elo', [pending?.playerA, pending?.playerB].some((p) => p?.uid === 'climber' && p.accountElo === 1650));

    slow.set('climber', 600);
    profiles.set('climber', saved('climber', { accountElo: 1 }));
    const stale = notify('climber');
    await sleep(100);
    slow.delete('climber');
    profiles.set('climber', saved('climber', { accountElo: 1700 }));
    await Promise.all([stale, notify('climber')]);
    await sleep(500);
    const ratings = { matchId: 'm1', game: 2, players: [
        { uid: 'climber', before: 1684, after: 1700, won: true, opponentName: 'rival' },
        { uid: 'gone', before: 1700, after: 1684, won: false, opponentName: 'climber' },
    ] };
    const tellRatings = async (secret: string) => (await fetch(`http://127.0.0.1:${PORT}/internal/ratings-changed`, {
        method: 'POST', headers: { Authorization: `Bearer ${secret}` }, body: JSON.stringify(ratings),
    })).status;
    const told = (client: Client) => client.messages.filter((m) => m.type === 'rating-changed');
    check('an Elo change needs the server secret', (await tellRatings('wrong')) === 403);
    check('an Elo change is accepted with one player offline', (await tellRatings('stub-secret')) === 200);
    await sleep(SETTLE_MS);
    check('a player is told their own Elo change', JSON.stringify(told(climber)) === JSON.stringify([
        { type: 'rating-changed', matchId: 'm1', game: 2, before: 1684, after: 1700, won: true, opponentName: 'rival' },
    ]));
    check('nobody else is told', told(watcher).length === 0);
    check('a slow old reload cannot undo a newer one', seen(watcher, 'climber').accountElo === 1700);
    check('reloading someone offline is harmless', (await notify('nobody')) === 200);
    climber.ws.close();
    rival.ws.close();
}

async function testUnavailable(watcher: Client) {
    profiles.set('early', saved('early'));
    offline.add('early');
    const [early, fresh] = await Promise.all([connect('early', FAKE), connect('fresh', FAKE)]);
    const user = seen(watcher, 'early');
    check('without a profile a player joins as Player', user.userName === 'Player' && user.accountElo === 1200 && !user.userTitle);
    setQueued(early, true);
    await sleep(SETTLE_MS);
    const refusal = early.messages.find((m) => m.type === 'rank-queue-cancelled');
    check('ranked waits for the profile', refusal?.reason === 'profile-unavailable' && !seen(watcher, 'early').isRankQueued);
    offline.delete('early');
    profiles.set('fresh', saved('fresh'));
    await sleep(2500);
    check('the profile loads once the API is back', seen(watcher, 'early').userName === 'early-name');
    check('a brand-new account gets its profile', seen(watcher, 'fresh').userName === 'fresh-name');
    setQueued(early, true);
    await sleep(SETTLE_MS);
    check('ranked opens up afterwards', seen(watcher, 'early').isRankQueued === true);

    slow.set('stuck', 10_000);
    profiles.set('stuck', saved('stuck'));
    const stuck = await connect('stuck', {}, 3500);
    check('a slow API does not block joining', seen(watcher, 'stuck')?.userName === 'Player');
    [early, fresh, stuck].forEach((client) => client.ws.close());
}

async function startServer(): Promise<ChildProcess> {
    const fixtures = ['stub-keys.js', 'stub-login.js'].flatMap((file) => ['-r', path.join(__dirname, 'fixtures', file)]);
    const apiPort = String((api.address() as net.AddressInfo).port);
    const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', ...fixtures, process.env.TEST_SERVER_ENTRY ?? path.join(__dirname, '../websocket-server/server.ts')],
        { env: { ...process.env, VNEW_SIGNAL_PORT: String(PORT), TEST_KEYS_API_PORT: apiPort }, stdio: ['ignore', 'pipe', 'pipe'] }
    );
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
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', () => resolve()));
    const server = await startServer();
    try {
        profiles.set('watcher', saved('watcher'));
        const watcher = await connect('watcher');
        await testFakeProfiles(watcher);
        await testClientFields(watcher);
        await testReload(watcher);
        await testUnavailable(watcher);
    } finally {
        server.kill();
        api.close();
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
