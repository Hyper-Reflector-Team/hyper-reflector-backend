// Players in different lobbies share one ranked queue.
import { spawn } from 'child_process';
import path from 'path';
import WebSocket from 'ws';

const PORT = Number(process.env.TEST_RANK_PORT ?? 3946);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name: string, passed: boolean, detail?: unknown) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    if (!passed) failures++;
}

async function login(uid: string, lobbyId: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const messages: any[] = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    ws.send(JSON.stringify({ type: 'join', idToken: `test:${uid}`, user: { uid, lobbyId } }));
    await sleep(400);
    const queue = (value: boolean, rankQueueGameName = 'sfiii3nr1') => ws.send(JSON.stringify({
        type: 'updateSocketState', data: { uid, lobbyId, stateToUpdate: { key: 'isRankQueued', value }, rankQueueGameName },
    }));
    const last = (type: string) => messages.filter((m) => m.type === type).pop();
    const searching = () => last('rank-queue')?.players.map((p: any) => `${p.uid}:${p.gameName}`).join();
    return { ws, queue, last, searching, send: (message: object) => ws.send(JSON.stringify(message)) };
}

async function run() {
    const ann = await login('rank-ann', 'lobby-x');
    const bea = await login('rank-bea', 'lobby-y');
    const cat = await login('rank-cat', 'lobby-z');

    ann.queue(true);
    await sleep(1300);
    check('everyone sees who is searching, in any lobby', bea.searching() === 'rank-ann:sfiii3nr1' && ann.searching() === bea.searching(), bea.searching());
    const shown = bea.last('rank-queue')?.players[0] ?? {};
    check('without saying which lobby they are in', shown.userName !== undefined && !('lobbyId' in shown) && !('lastKnownPings' in shown), shown);
    const late = await login('rank-dee', 'lobby-w');
    check('so does someone who logs in later', late.searching() === 'rank-ann:sfiii3nr1', late.searching());

    cat.queue(true, 'vsavj');
    await sleep(1300);
    check('another game does not match', !cat.last('rank-queue-pending') && bea.searching() === 'rank-ann:sfiii3nr1,rank-cat:vsavj', bea.searching());

    bea.queue(true);
    await sleep(1300);
    const found = bea.last('rank-queue-pending');
    check('players in different lobbies are matched', !!found && ann.last('rank-queue-pending')?.matchId === found.matchId);
    check('and stop searching', cat.searching() === 'rank-cat:vsavj', cat.searching());
    const beaInList = bea.last('connected-users')?.users.find((user: any) => user.uid === 'rank-bea');
    check('in the player list too', beaInList?.isRankQueued !== true, beaInList);

    cat.ws.close();
    await sleep(1300);
    check('leaving removes them', bea.searching() === '', bea.searching());
}

async function main() {
    const server = spawn(process.execPath, [
        '-r', 'ts-node/register/transpile-only', '-r', './src/tests/fixtures/stub-keys.js', '-r', './src/tests/fixtures/stub-login.js', 'src/websocket-server/server.ts',
    ], { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, VNEW_SIGNAL_PORT: String(PORT) } });
    try {
        await new Promise<void>((resolve, reject) => {
            server.stdout.on('data', (data) => /listening on port/.test(String(data)) && resolve());
            server.on('exit', () => reject(new Error('The server stopped.')));
            setTimeout(() => reject(new Error('The server did not start.')), 30_000).unref();
        });
        await run();
    } finally {
        server.kill();
    }
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
