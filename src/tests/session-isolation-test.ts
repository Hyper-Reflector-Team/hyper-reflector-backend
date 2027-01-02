import { ChildProcess, spawn } from 'child_process';
import path from 'path';
import WebSocket from 'ws';

const { verifyMatchTicket } = require('../shared/match-ticket');

const PORT = Number(process.env.TEST_SIGNAL_PORT ?? 3994);
const SERVER_ENTRY = process.env.TEST_SERVER_ENTRY ?? path.join(__dirname, '../websocket-server/server.ts');
const KEYS_FIXTURE = path.join(__dirname, 'fixtures/stub-keys.js');
const LOGIN_FIXTURE = path.join(__dirname, 'fixtures/stub-login.js');
const MATCH_SECRET = 'stub-match-secret-'.repeat(2);
const DEFAULT_LOBBY = 'Hyper Reflector';
const SETTLE_MS = 400;

type Client = { ws: WebSocket; uid: string; messages: any[] };

let failures = 0;
const openClients: Client[] = [];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const send = (client: Client, payload: unknown) => client.ws.send(JSON.stringify(payload));
const ofType = (client: Client, type: string) => client.messages.filter((m) => m.type === type);

function check(name: string, passed: boolean) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}`);
    if (!passed) failures++;
}

function membersSeenBy(client: Client, lobbyId: string): string[] {
    const lists = ofType(client, 'connected-users').filter((m) => m.lobbyId === lobbyId);
    return (lists[lists.length - 1]?.users ?? []).map((u: any) => u.uid);
}

async function open(uid: string, ip = '127.0.0.1'): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, {
        headers: { 'x-forwarded-for': ip },
    });
    const client: Client = { ws, uid, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
    });
    openClients.push(client);
    return client;
}

async function connect(uid: string, options: { lobbyId?: string; pass?: string; ip?: string } = {}): Promise<Client> {
    const client = await open(uid, options.ip);
    send(client, {
        type: 'join',
        idToken: `test:${uid}`,
        user: {
            uid,
            userName: uid,
            accountElo: 1200,
            userEmail: `${uid}@private.test`,
            gravEmail: `${uid}@gravatar.test`,
            lobbyId: options.lobbyId ?? DEFAULT_LOBBY,
        },
        pass: options.pass ?? '',
    });
    await sleep(SETTLE_MS);
    return client;
}

async function closeAll() {
    openClients.splice(0).forEach((client) => client.ws.close());
    await sleep(SETTLE_MS);
}

function setQueued(client: Client, value: boolean) {
    send(client, {
        type: 'updateSocketState',
        data: {
            uid: client.uid,
            lobbyId: DEFAULT_LOBBY,
            stateToUpdate: { key: 'isRankQueued', value },
            rankQueueGameName: 'sfiii3nr1',
        },
    });
}

async function acceptChallenge(challenger: Client, opponent: Client) {
    send(challenger, { type: 'challenge', to: opponent.uid });
    await sleep(SETTLE_MS);
    send(opponent, { type: 'challenge-accept', to: challenger.uid });
    await sleep(SETTLE_MS);
}

const requestMatch = (sender: Client, challenger: Client, opponent: Client) =>
    send(sender, {
        type: 'request-match',
        challengerId: challenger.uid,
        opponentId: opponent.uid,
        requestedBy: challenger.uid,
    });

function holdsOwnTicket(player: Client, opponent: Client, slot: 0 | 1, ranked: boolean) {
    const start = ofType(player, 'match-start')[0];
    const claims = verifyMatchTicket(start?.ticket, MATCH_SECRET);
    return (
        !!claims &&
        claims.matchId === start.matchId &&
        claims.uid === player.uid &&
        claims.peerUid === opponent.uid &&
        claims.slot === slot &&
        claims.ranked === ranked
    );
}

async function testLogin() {
    const attempts: Array<[string, unknown]> = [
        ['no token', undefined],
        ['an empty token', ''],
        ['a made-up token', 'not-a-token'],
        ['a token that is not text', { uid: 'victim' }],
    ];
    for (const [name, idToken] of attempts) {
        const client = await open('victim');
        const closed = new Promise<number>((resolve) => client.ws.on('close', resolve));
        send(client, { type: 'join', idToken, user: { uid: 'victim', userName: 'victim' } });
        const code = await Promise.race([closed, sleep(3000)]);
        check(`${name} is refused`, code === 4001 && client.messages.map((m) => m.type).join() === 'join-refused');
    }

    const watcher = await connect('login-watcher');
    const liar = await open('liar');
    send(liar, { type: 'join', idToken: 'test:liar', user: { uid: 'victim', userName: 'liar', currentMatchId: 'x' } });
    await sleep(SETTLE_MS);
    const members = membersSeenBy(watcher, DEFAULT_LOBBY);
    check('the player ID comes from the token', members.includes('liar') && !members.includes('victim'));
    check('a match ID sent on join is ignored', !JSON.stringify(watcher.messages).includes('"currentMatchId":"x"'));

    send(liar, { type: 'join', idToken: 'test:someone-else', user: { userName: 'x' } });
    await sleep(SETTLE_MS);
    check('a connection cannot switch players', liar.ws.readyState === WebSocket.CLOSED);

    const silent = await open('never-joined');
    send(silent, { type: 'sendMessage', message: 'spoof', sender: { uid: watcher.uid } });
    send(silent, { type: 'createLobby', lobbyId: 'no-login', user: { uid: watcher.uid } });
    await sleep(SETTLE_MS);
    check('nothing works before joining', silent.messages.length === 0 && !JSON.stringify(watcher.messages).includes('spoof'));

    const slow = await open('slow');
    send(slow, { type: 'join', idToken: 'test-slow:slow', user: { userName: 'slow' } });
    send(slow, { type: 'subscribeLobby', lobbyId: 'side-lobby' });
    await sleep(500 + SETTLE_MS);
    check('messages sent during the login check still work', membersSeenBy(slow, 'side-lobby').includes('slow'));

    const gone = await open('gone');
    send(gone, { type: 'join', idToken: 'test-slow:gone', user: { userName: 'gone' } });
    await sleep(100);
    gone.ws.close();
    await sleep(500 + SETTLE_MS);
    check('leaving during the login check leaves nobody behind', !membersSeenBy(watcher, DEFAULT_LOBBY).includes('gone'));
    await closeAll();
}

async function testImpersonation() {
    const [victim, friend, evil] = [await connect('victim'), await connect('friend'), await connect('evil')];
    const asVictim = { uid: victim.uid, userName: 'victim', lobbyId: DEFAULT_LOBBY };

    send(evil, { type: 'createLobby', lobbyId: 'evil-lobby', user: asVictim });
    send(evil, { type: 'subscribeLobby', lobbyId: 'evil-side', user: asVictim });
    await sleep(SETTLE_MS);
    check("lobbies can't be joined for someone else", !JSON.stringify(victim.messages).includes('"lobbyId":"evil-'));
    send(friend, { type: 'challenge', to: victim.uid });
    await sleep(SETTLE_MS);
    check(
        "creating a lobby can't take over a connection",
        ofType(victim, 'challenge').length === 1 && ofType(evil, 'challenge').length === 0
    );

    send(evil, { type: 'challenge', from: victim.uid, to: friend.uid, candidate: '203.0.113.7' });
    send(evil, { type: 'webrtc-ping-candidate', from: evil.uid, to: friend.uid, candidate: '203.0.113.7' });
    await sleep(SETTLE_MS);
    const [challenge, ...others] = ofType(friend, 'challenge');
    check('challenges come from the sender', challenge?.from === 'evil' && others.length === 0);
    check("challenges can't carry an address", !JSON.stringify(friend.messages).includes('203.0.113.7'));

    send(evil, { type: 'changeLobby', newLobbyId: 'evil-lobby', user: asVictim });
    await sleep(SETTLE_MS);
    check("someone else can't be moved between lobbies", membersSeenBy(friend, DEFAULT_LOBBY).includes('victim'));

    await connect('evil');
    const evilAgain = openClients[openClients.length - 1];
    send(evilAgain, { type: 'sendMessage', message: 'chat-as-victim', sender: asVictim });
    await sleep(SETTLE_MS);
    const chat = ofType(friend, 'getRoomMessage').find((m) => JSON.stringify(m).includes('chat-as-victim'));
    check('chat is sent under your own name', !!chat && !JSON.stringify(chat).includes('"victim"'));

    for (const key of ['uid', 'currentMatchId', 'userName']) {
        send(evilAgain, {
            type: 'updateSocketState',
            data: { uid: 'evil', lobbyId: DEFAULT_LOBBY, stateToUpdate: { key, value: 'forged' } },
        });
    }
    await sleep(SETTLE_MS);
    const lists = JSON.stringify(ofType(friend, 'connected-users'));
    check("server-owned fields can't be overwritten", !lists.includes('forged') && lists.includes('"evil"'));

    send(victim, { type: 'createLobby', lobbyId: 'victims-lobby', gameName: 'sfiii3nr1' });
    await sleep(SETTLE_MS);
    send(evilAgain, { type: 'updateLobbyGame', lobbyId: 'victims-lobby', gameName: 'hijacked' });
    await sleep(SETTLE_MS);
    check('only the owner can change a lobby game', !JSON.stringify(friend.messages).includes('hijacked'));
    send(victim, { type: 'updateLobbyGame', lobbyId: 'victims-lobby', gameName: 'owner-choice' });
    await sleep(SETTLE_MS);
    check('the owner can change a lobby game', JSON.stringify(friend.messages).includes('owner-choice'));

    send(evilAgain, { type: 'mini-game-challenge', challengerId: victim.uid, opponentId: friend.uid, gameType: 'rps' });
    await sleep(SETTLE_MS);
    check('mini-game challenges come from the sender', ofType(friend, 'mini-game-challenge')[0]?.challengerId === 'evil');
    const sessionId = ofType(friend, 'mini-game-challenge')[0]?.sessionId;
    send(victim, { type: 'mini-game-decline', sessionId, playerId: friend.uid });
    await sleep(SETTLE_MS);
    check("outsiders can't decline a mini-game", ofType(friend, 'mini-game-result').length === 0);
    send(friend, { type: 'mini-game-decline', sessionId, playerId: friend.uid });
    await sleep(SETTLE_MS);

    send(victim, { type: 'tournament-subscribe', tournamentId: 't1', uid: victim.uid });
    send(evilAgain, { type: 'tournament-unsubscribe', tournamentId: 't1', uid: victim.uid });
    send(evilAgain, { type: 'tournament-changed', tournamentId: 't1', uid: friend.uid });
    await sleep(SETTLE_MS);
    check("players can't announce tournament changes", ofType(victim, 'tournament-changed').length === 0);
    const announce = (secret: string) =>
        fetch(`http://127.0.0.1:${PORT}/internal/tournament-changed`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${secret}` },
            body: JSON.stringify({ tournamentId: 't1' }),
        });
    check('announcing a tournament change needs the server secret', (await announce('wrong')).status === 403);
    await announce('stub-secret');
    await sleep(SETTLE_MS);
    check("someone else can't be unsubscribed from a tournament", ofType(victim, 'tournament-changed').length === 1);
    await closeAll();
}

async function testMatchConsent() {
    const [a, b, outsider] = [await connect('consent-a'), await connect('consent-b'), await connect('outsider')];
    const starts = () => ofType(a, 'match-start').length + ofType(b, 'match-start').length;

    requestMatch(a, a, b);
    await sleep(SETTLE_MS);
    check('a match needs an accepted challenge', starts() === 0 && ofType(a, 'match-start-error').length === 1);

    send(b, { type: 'challenge-accept', to: a.uid });
    requestMatch(b, b, a);
    await sleep(SETTLE_MS);
    check('accepting a challenge nobody sent does nothing', starts() === 0);

    send(a, { type: 'challenge', to: b.uid });
    await sleep(SETTLE_MS);
    requestMatch(a, a, b);
    await sleep(SETTLE_MS);
    check('an unanswered challenge is not enough', starts() === 0);

    send(b, { type: 'challenge-decline', to: a.uid });
    send(b, { type: 'challenge-accept', to: a.uid });
    await sleep(SETTLE_MS);
    requestMatch(a, a, b);
    await sleep(SETTLE_MS);
    check('a declined challenge cannot start a match', starts() === 0);

    await acceptChallenge(a, b);
    requestMatch(outsider, a, b);
    await sleep(SETTLE_MS);
    check('an outsider cannot start the match', starts() === 0);
    requestMatch(a, a, b);
    await sleep(SETTLE_MS);
    check('an accepted challenge starts one match', starts() === 2);
    check('each player gets a ticket for their own side', holdsOwnTicket(a, b, 0, false) && holdsOwnTicket(b, a, 1, false));

    requestMatch(a, a, b);
    await sleep(SETTLE_MS);
    check('an accepted challenge works only once', starts() === 2 && ofType(b, 'match-force-close').length === 0);
    send(a, { type: 'matchEnd' });
    await sleep(SETTLE_MS);

    await acceptChallenge(a, b);
    a.ws.close();
    await sleep(SETTLE_MS);
    const returned = await connect('consent-a');
    requestMatch(returned, returned, b);
    await sleep(SETTLE_MS);
    check('dropping clears accepted challenges', ofType(returned, 'match-start').length === 0);
    await closeAll();
}

async function testMatchEnd() {
    const a = await connect('match-a');
    const b = await connect('match-b');
    const bystander = await connect('bystander');
    await acceptChallenge(a, b);
    requestMatch(a, a, b);
    await sleep(SETTLE_MS);
    const matchId = ofType(a, 'match-start')[0]?.matchId;
    check('match starts for both players', !!matchId && ofType(b, 'match-start')[0]?.matchId === matchId);

    send(bystander, { type: 'matchEnd', userUID: a.uid });
    await sleep(SETTLE_MS);
    check("a bystander cannot end someone else's match", ofType(b, 'match-force-close').length === 0);

    send(a, { type: 'matchEnd', userUID: a.uid });
    setQueued(a, true);
    await sleep(SETTLE_MS);
    check('the opponent is told the match ended', ofType(b, 'match-force-close')[0]?.matchId === matchId);
    check(
        'nobody else is told their match ended',
        ofType(bystander, 'matchEndedClose').length + ofType(bystander, 'match-force-close').length === 0
    );

    setQueued(b, true);
    await sleep(SETTLE_MS);
    check(
        'both players can re-queue straight after a match',
        ofType(a, 'rank-queue-pending').length === 1 && ofType(b, 'rank-queue-pending').length === 1
    );

    a.messages.length = 0;
    const rankedMatchId = ofType(b, 'rank-queue-pending')[0]?.matchId;
    b.messages.length = 0;
    for (const player of [a, b]) send(player, { type: 'rank-queue-accept', matchId: rankedMatchId, uid: player.uid });
    await sleep(SETTLE_MS);
    const [first, second] = ofType(a, 'match-start')[0]?.playerSlot === 0 ? [a, b] : [b, a];
    check('ranked matches come with ranked tickets', holdsOwnTicket(first, second, 0, true) && holdsOwnTicket(second, first, 1, true));
    await closeAll();
}

async function testReconnect() {
    const first = await connect('reconnector');
    const other = await connect('observer');
    const second = await connect('reconnector');
    first.ws.close();
    await sleep(SETTLE_MS);

    check('a reconnected player stays in the lobby', membersSeenBy(other, DEFAULT_LOBBY).includes('reconnector'));
    send(other, { type: 'sendMessage', message: 'hello', sender: { uid: other.uid, lobbyId: DEFAULT_LOBBY } });
    await sleep(SETTLE_MS);
    check('a reconnected player still receives chat', ofType(second, 'getRoomMessage').length === 1);
    await closeAll();
}

async function testRankedQueueAfterDrop() {
    const dropped = await connect('queue-dropper');
    setQueued(dropped, true);
    await sleep(SETTLE_MS);
    dropped.ws.close();
    await sleep(SETTLE_MS);
    const returned = await connect('queue-dropper');
    const waiting = await connect('queue-waiter');
    setQueued(waiting, true);
    await sleep(SETTLE_MS);
    check('a dropped player leaves the ranked queue', ofType(returned, 'rank-queue-pending').length === 0);

    setQueued(returned, true);
    await sleep(SETTLE_MS);
    const matchId = ofType(waiting, 'rank-queue-pending')[0]?.matchId;
    check('a returning player can queue again', !!matchId);

    returned.ws.close();
    await sleep(SETTLE_MS);
    const cancelled = ofType(waiting, 'rank-queue-cancelled')[0];
    check('a pending ranked match is cancelled when a player drops', !!matchId && cancelled?.matchId === matchId);

    const third = await connect('queue-third');
    setQueued(waiting, true);
    setQueued(third, true);
    await sleep(SETTLE_MS);
    await connect('queue-third');
    await sleep(SETTLE_MS);
    check('a pending ranked match is cancelled when a session is replaced', ofType(waiting, 'rank-queue-cancelled').length === 2);
    await closeAll();
}

async function testPrivateFields() {
    const watcher = await connect('watcher');
    const target = await connect('target', { ip: '8.8.8.8' });
    await sleep(1500);
    send(target, { type: 'sendMessage', message: 'hi', sender: { uid: target.uid, lobbyId: DEFAULT_LOBBY } });
    const late = await connect('late-joiner');

    const geoArrived = ofType(target, 'update-user-pinged').some((m) => m.data?.ip === '8.8.8.8');
    check('geo lookup ran for the target player', geoArrived);
    const received = JSON.stringify([...watcher.messages, ...late.messages]);
    check('the target player is visible to others', received.includes('"uid":"target"'));
    for (const secret of ['8.8.8.8', 'target@private.test', 'target@gravatar.test', 'pingLat', 'pingLon']) {
        const visible = secret.startsWith('ping')
            ? JSON.stringify([...ofType(watcher, 'connected-users'), ...ofType(late, 'connected-users')]).includes(secret)
            : received.includes(secret);
        check(`others never receive ${secret}`, !visible);
    }
    await closeAll();
}

async function testLobbyPasswords() {
    const lobbyId = 'secret-room';
    const owner = await connect('owner');
    send(owner, { type: 'createLobby', lobbyId, pass: 'hunter2', isPrivate: true, user: { uid: owner.uid } });
    await sleep(SETTLE_MS);

    const intruder = await connect('intruder', { lobbyId, pass: 'wrong', ip: '8.8.8.8' });
    await sleep(1500);
    send(intruder, {
        type: 'updateSocketState',
        data: { uid: intruder.uid, lobbyId, stateToUpdate: { key: 'isAfk', value: true } },
    });
    await sleep(SETTLE_MS);
    check('a wrong password is refused on join', !membersSeenBy(owner, lobbyId).includes('intruder'));
    check('a refused player lands in the default lobby', membersSeenBy(owner, DEFAULT_LOBBY).includes('intruder'));
    check('the lobby password is never sent out', !JSON.stringify(intruder.messages).includes('hunter2'));

    await connect('friend', { lobbyId, pass: 'hunter2' });
    check('the right password is accepted on join', membersSeenBy(owner, lobbyId).includes('friend'));

    await connect('locker', { pass: 'lock-everyone-out' });
    await connect('newcomer');
    check('nobody can lock the default lobby', membersSeenBy(owner, DEFAULT_LOBBY).includes('newcomer'));
    await closeAll();
}

async function startServer(): Promise<ChildProcess> {
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', '-r', KEYS_FIXTURE, '-r', LOGIN_FIXTURE, SERVER_ENTRY], {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(PORT), VNEW_TRUST_PROXY: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Server did not start:\n${output}`)), 30_000);
        const onData = (data: Buffer) => {
            output += data.toString();
            if (output.includes('listening on port')) {
                clearTimeout(timer);
                resolve();
            }
        };
        child.stdout!.on('data', onData);
        child.stderr!.on('data', onData);
        child.once('exit', (code) => reject(new Error(`Server exited with ${code}:\n${output}`)));
    });
    return child;
}

async function main() {
    const server = await startServer();
    try {
        await testLogin();
        await testImpersonation();
        await testMatchConsent();
        await testMatchEnd();
        await testReconnect();
        await testRankedQueueAfterDrop();
        await testPrivateFields();
        await testLobbyPasswords();
    } finally {
        server.kill();
    }
    console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
