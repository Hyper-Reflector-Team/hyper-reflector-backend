// Checks the ping estimates, what players see of each other's connection, and the pings they measure through
// Cloudflare. First the numbers and then a running server.
import { ChildProcess, spawn } from 'child_process';
import path from 'path';
import WebSocket from 'ws';

import { readConnection } from '../websocket-server/services/connection';
import { estimatePing } from '../websocket-server/services/ping-estimate';
import { isRelayAddress } from '../websocket-server/services/relay-pings';

const PORT = Number(process.env.TEST_PING_PORT ?? 3940);
const SETTLE_MS = 400;
// Public DNS servers in the US and Japan, so the address lookup has something to find.
const [US, JAPAN] = ['8.8.8.8', '202.12.27.33'];

type Client = { ws: WebSocket; messages: any[] };

let failures = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function check(name: string, passed: boolean, detail?: unknown) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed || detail === undefined ? '' : ` ${JSON.stringify(detail)}`}`);
    if (!passed) failures++;
}

function testNumbers() {
    const tokyo = { pingLat: 35.77, pingLon: 140.39 };
    const sanJose = { pingLat: 37.36, pingLon: -121.93 };
    const at = (place: object, ms: number) => ({ ...place, connection: { ms } as any });
    const far = estimatePing(at(tokyo, 8), at(sanJose, 2))!;
    check('Tokyo to San Jose comes close to the 107 to 117 ms measured', far > 105 && far < 125, far);
    check('the same place costs both connections', estimatePing(at(tokyo, 8), at(tokyo, 8)) === 16);
    check('a player who measured nothing counts as 10 ms', estimatePing(tokyo, tokyo) === 20);
    check('no location, no estimate', estimatePing(tokyo, {}) === null);
    check('the equator is a location', estimatePing({ pingLat: 0, pingLon: 0 }, { pingLat: 0, pingLon: 0 }) === 20);
    const junk = [null, 5, {}, { ms: '8' }, { ms: -1 }, { ms: NaN }, { ms: Infinity }, { ms: 2001 }, { ms: null }];
    check('junk reports are refused', junk.every((data) => readConnection(data) === null));
    const odd = readConnection({ ms: 8, adapter: '<b>', issue: 'virus', lossPercent: 900, jitterMs: 'x' })!.quality;
    check('odd details fall back', JSON.stringify(odd) === '{"adapter":"unknown","issue":null,"lossPercent":0,"jitterMs":0}', odd);

    check('a relay address is accepted', isRelayAddress('104.30.148.140:64811'));
    const unsafe = [
        null, 5, {}, '', '104.30.148.140', '104.30.148.140:53', '104.30.148.140:70000', '104.30.148.140:5000:1', 'a.b.c.d:5000',
        '127.0.0.1:5000', '10.0.0.1:5000', '192.168.1.1:5000', '172.16.0.1:5000', '169.254.1.1:5000', '100.64.0.1:5000',
        '224.0.0.1:5000', '255.255.255.255:5000', '0.0.0.0:5000', '[::1]:5000',
    ];
    check('addresses inside a network are refused', unsafe.filter(isRelayAddress).length === 0, unsafe.filter(isRelayAddress));
}

async function join(uid: string, address: string): Promise<Client> {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { 'x-forwarded-for': address } });
    const client: Client = { ws, messages: [] };
    ws.on('message', (raw) => client.messages.push(JSON.parse(raw.toString())));
    await new Promise<void>((resolve, reject) => ws.once('open', () => resolve()).once('error', reject));
    ws.send(JSON.stringify({ type: 'join', idToken: `test:${uid}`, user: { uid, lobbyId: 'Hyper Reflector' } }));
    await sleep(1000);
    return client;
}

/** The newest ping this player was told for another one. */
function pingTo({ messages }: Client, uid: string) {
    const entries = messages
        .filter((m) => m.type === 'update-user-pinged')
        .flatMap(({ data }) => (data.isNewPing ? [data] : data.lastKnownPings));
    return entries.filter(({ id }: any) => id === uid).pop();
}

async function send(client: Client, message: object) {
    client.ws.send(JSON.stringify(message));
    await sleep(SETTLE_MS);
}

const report = (client: Client, ms: unknown, details: object = {}) => send(client, { type: 'connection-quality', ms, ...details });
const last = ({ messages }: Client, type: string) => messages.filter((m) => m.type === type).pop();
const seenBy = (client: Client, uid: string) => last(client, 'connected-users')?.users.find((user: any) => user.uid === uid);

async function testServer() {
    const a = await join('a', US);
    const b = await join('b', JAPAN);
    const first = pingTo(a, 'b')?.ping;
    check('both get the same estimate when one joins', first > 60 && pingTo(b, 'a')?.ping === first, [first, pingTo(b, 'a')]);

    await report(b, 40, { adapter: 'wifi' });
    check('a slow connection raises it for both', pingTo(a, 'b').ping === first + 30 && pingTo(b, 'a').ping === first + 30);
    check('others see wifi', seenBy(a, 'b').connectionQuality.adapter === 'wifi' && !seenBy(a, 'b').connectionQuality.issue);
    const count = a.messages.length;
    await report(b, 42, { adapter: 'wifi' });
    check('a tiny change is not sent around', a.messages.length === count);
    await report(b, 42, { adapter: 'wifi', issue: 'loss', lossPercent: 3.25 });
    const { connectionQuality } = seenBy(a, 'b');
    check('others see what is wrong', connectionQuality.issue === 'loss' && connectionQuality.lossPercent === 3.3, connectionQuality);
    check('only the player with the problem is marked', !seenBy(b, 'a').connectionQuality?.issue);
    await report(b, 'junk');
    check('junk changes nothing', pingTo(a, 'b').ping === first + 30);

    const c = await join('c', US);
    check('a newcomer gets both', pingTo(c, 'b')?.ping === first + 32 && seenBy(c, 'b').connectionQuality.issue === 'loss');

    for (let i = 0; i < 12; i++) await report(c, 10, { lossPercent: i }).catch(() => {});
    check('too many reports are ignored', seenBy(a, 'c').connectionQuality.lossPercent === 9, seenBy(a, 'c').connectionQuality);

    const shared = JSON.stringify(a.messages.filter((m) => m.type === 'connected-users' || m.data?.isNewPing));
    check('others never get the address, location or own time', !/"connection"|pingLat|202\.12|relayPings/.test(shared));
    [a, b, c].forEach(({ ws }) => ws.close());
    await sleep(SETTLE_MS);
}

async function testRelayPings() {
    const a = await join('ra', US);
    const b = await join('rb', JAPAN);
    await send(a, { type: 'relay-ping-login' });
    check('hands out a login', last(a, 'relay-ping-login')?.login.username.startsWith('test-') && last(a, 'relay-ping-login').seconds === 600);
    for (let i = 0; i < 10; i++) await send(a, { type: 'relay-ping-login' });
    check('not without end', a.messages.filter((m) => m.type === 'relay-ping-login').length === 10 && !!last(a, 'relay-ping-unavailable'));

    await send(a, { type: 'relay-ping-address', address: '104.30.148.140:64811' });
    check('others learn where to measure', seenBy(b, 'ra').pingRelay === '104.30.148.140:64811');
    await send(a, { type: 'relay-ping-address', address: '192.168.1.1:5000' });
    check('a bad address removes it', seenBy(b, 'ra').pingRelay === undefined);

    await send(a, { type: 'relay-ping-results', pings: [null, { id: 'nobody', ping: 5 }, { id: 'rb', ping: -1 }, { id: 'rb', ping: 181.4 }, { id: 'ra', ping: 1 }] });
    await send(b, { type: 'relay-ping-results', pings: [{ id: 'ra', ping: 12 }] });
    await report(b, 10, { adapter: 'wifi' });
    for (const [client, uid] of [[a, 'ra'], [b, 'rb']] as const) {
        const stateToUpdate = { key: 'isRankQueued', value: true };
        await send(client, { type: 'updateSocketState', data: { uid, lobbyId: 'Hyper Reflector', stateToUpdate, rankQueueGameName: 'sfiii3nr1' } });
    }
    const pending = last(a, 'rank-queue-pending');
    check('ranked uses the slower measured ping', pending?.playerA.ping === 181, pending);
    const opponent = [pending?.playerA, pending?.playerB].find((player) => player?.uid === 'rb');
    check('ranked shows the connection', opponent?.connectionQuality?.adapter === 'wifi');
    [a, b].forEach(({ ws }) => ws.close());
}

async function startServer(): Promise<ChildProcess> {
    const entry = path.join(__dirname, '../websocket-server/server.ts');
    const fixtures = ['stub-keys.js', 'stub-login.js'].flatMap((file) => ['-r', path.join(__dirname, 'fixtures', file)]);
    const child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', ...fixtures, entry], {
        env: { ...process.env, VNEW_SIGNAL_PORT: String(PORT), VNEW_TRUST_PROXY: '1' },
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
    testNumbers();
    const server = await startServer();
    try {
        await testServer();
        await testRelayPings();
    } finally {
        server.kill();
    }
    process.exit(failures ? 1 : 0);
}

main().catch((error) => {
    console.error(error);
    process.exit(1);
});
