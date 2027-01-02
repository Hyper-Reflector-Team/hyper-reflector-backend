// Runs the websocket server with the real waits between chat messages.
import { spawn } from 'child_process';
import path from 'path';
import WebSocket from 'ws';

const PORT = Number(process.env.TEST_CHAT_PORT ?? 3945);
const LOBBY = 'Hyper Reflector';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;

function check(name: string, passed: boolean, detail?: unknown) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    if (!passed) failures++;
}

async function login(uid: string) {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    const messages: any[] = [];
    ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    await new Promise((resolve, reject) => ws.once('open', resolve).once('error', reject));
    ws.send(JSON.stringify({ type: 'join', idToken: `test:${uid}`, user: { uid, lobbyId: LOBBY } }));
    await sleep(300);
    const say = async (message: string, lobbyId = LOBBY) => {
        ws.send(JSON.stringify({ type: 'sendMessage', message, sender: { lobbyId } }));
        await sleep(120);
    };
    const heard = () => messages.filter((m) => m.type === 'getRoomMessage').map((m) => m.message);
    const refusals = () => messages.filter((m) => m.type === 'rate-limited').length;
    return { ws, say, heard, refusals };
}

async function run() {
    const ann = await login('chat-ann');
    const bea = await login('chat-bea');

    await ann.say('one');
    await ann.say('two');
    check('a second message right away is refused', bea.heard().join() === 'one' && ann.refusals() === 1, bea.heard());
    await bea.say('hi');
    check('others can still talk', ann.heard().join() === 'one,hi', ann.heard());
    ann.ws.close();
    await sleep(100);
    const annAgain = await login('chat-ann');
    await annAgain.say('back');
    check('reconnecting does not skip the wait', !bea.heard().includes('back'));
    await sleep(2000);
    await annAgain.say(':gg:');
    check('after two seconds they can talk again', bea.heard().includes(':gg:'), bea.heard());

    await sleep(2000);
    await annAgain.say(':GG:');
    check('another sticker has to wait longer', !bea.heard().includes(':GG:'));
    await annAgain.say('text');
    check('but a message does not', bea.heard().includes('text'), bea.heard());

    bea.ws.send(JSON.stringify({ type: 'createLobby', lobbyId: 'beas', pass: '', isPrivate: false }));
    await sleep(300);
    for (const text of ['a', ':gg:', ':gg:', 'b']) await bea.say(text, 'beas');
    check('the lobby owner never waits in their own lobby', bea.heard().slice(-4).join() === 'a,:gg:,:gg:,b', bea.heard());

    const moderator = await login('staff-cat');
    for (const text of ['c', ':gg:', ':gg:', 'd']) await moderator.say(text);
    check('moderators never wait', moderator.heard().slice(-4).join() === 'c,:gg:,:gg:,d' && !moderator.refusals(), moderator.heard());
}

async function main() {
    const server = spawn(process.execPath, [
        '-r', 'ts-node/register/transpile-only', '-r', './src/tests/fixtures/stub-keys.js', '-r', './src/tests/fixtures/stub-login.js', 'src/websocket-server/server.ts',
    ], { cwd: path.resolve(__dirname, '../..'), env: { ...process.env, VNEW_SIGNAL_PORT: String(PORT), VNEW_CHAT_COOLDOWN: '1' } });
    try {
        await new Promise<void>((resolve, reject) => {
            server.stdout.on('data', (data) => /listening on port/.test(String(data)) && resolve());
            server.stderr.on('data', (data) => process.stderr.write(data));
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
