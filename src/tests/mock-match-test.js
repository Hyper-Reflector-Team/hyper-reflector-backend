require('./fixtures/stub-keys')
const assert = require('assert')
const net = require('net')
const Module = require('module')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')
const { verifyMatchTicket } = require('../shared/match-ticket')

const SECRET = 'stub-match-secret-'.repeat(2)
const ME = 'LcPLpfKXB0ON0UoIP9esWe73UJu2'
const GAME = 'sfiii3nr1'
const requests = []
const ratings = []
let answer
let api

const db = createFirestore()
const load = Module._load
Module._load = function (request, ...rest) {
    if (request === 'firebase-admin/firestore') return { getFirestore: () => db, FieldValue }
    if (request === 'firebase-admin/auth') return { getAuth: () => ({}) }
    if (request === 'axios') return { 
        post: async (url, body) => {
            assert.ok(url.endsWith('/internal/ratings-changed'), 'a mock match announced a profile change')
            ratings.push(body)
        },
    }
    return load.call(this, request, ...rest)
}

const appliance = net.createServer((socket) => {
    socket.on('error', () => {})
    socket.once('data', (data) => {
        requests.push(JSON.parse(data.toString().slice('--BEGIN--'.length, -'--END--'.length)))
        if (answer !== undefined) socket.end(answer)
    })
})
const granted = (SessionId) => `--START--${JSON.stringify({ Code: 0, Message: '', SessionId })}--END--`

const start = (options = {}, uid = ME) =>
    api.startMockMatch({ gameName: GAME, playerSlot: 0, playerName: 'Me', ...options }, uid)
const report = (ticket, winner, game = 1, uid = ME) => {
    const raw = JSON.stringify({
        'p1-win': winner === 1, 'p2-win': winner === 2,
        'player1-char': 2, 'player2-char': 11, 'player1-super': 0, 'player2-super': 2,
    })
    return api.reportMatchResult({ ticket, game, matchData: { raw } }, uid)
}
const history = (matchId) => db.read(`recent-matches/${ME}/sessions/${matchId}`)
const seedRealMatches = (count) => {
    for (let i = 1; i <= count; i++) db.seed(`recent-matches/${ME}/sessions/real-${i}`, { sessionId: `real-${i}`, timestamp: i })
}
const idsSeenBy = async (viewer, ...page) =>
    (await api.getUserMatches(ME, 2, ...page, ...Array(2 - page.length).fill(null), viewer)).matches.map((match) => match.id)

const tests = {
    async 'other accounts are refused and nothing is recorded'() {
        await assert.rejects(start({}, 'stranger'), (error) => error.status === 403)
        assert.strictEqual(requests.length, 0)
    },
    async 'starting a match asks for a recording and signs its id into the ticket'() {
        const { matchId, ticket, replay } = await start({ playerSlot: 1 })
        assert.deepStrictEqual(replay, { port: 7002, sessionId: 1798594993692 })
        const claims = verifyMatchTicket(ticket, SECRET)
        assert.deepStrictEqual(
            [claims.matchId, claims.uid, claims.slot, claims.mock, claims.replayId],
            [matchId, ME, 1, true, 1798594993692]
        )
        const { GameName, PlayerNames, MaxPlayerCount, TotalInputSize } = requests[0]
        assert.deepStrictEqual([GameName, PlayerNames, MaxPlayerCount, TotalInputSize], [GAME, ['Mock Opponent', 'Me'], 2, 10])
    },
    async 'names the appliance cannot store are cleaned up'() {
        await start({ playerName: 'ケン' })
        await start({ playerName: 'x'.repeat(200) })
        assert.deepStrictEqual(requests.map((request) => request.PlayerNames[0]), ['Player 1', 'x'.repeat(15)])
    },
    async 'other games start without a recording'() {
        assert.strictEqual((await start({ gameName: 'kof98' })).replay, null)
        assert.strictEqual(requests.length, 0)
    },
    async 'a match still starts when the appliance refuses, breaks or hangs'() {
        for (const bad of ['--START--{"Code":1,"Message":"no"}--END--', '--START--{oops--END--', 'garbage--END--', '', undefined]) {
            answer = bad
            const { ticket, replay } = await start()
            assert.ok(ticket)
            assert.strictEqual(replay, null)
        }
    },
    async 'bad requests are refused'() {
        await assert.rejects(start({ playerSlot: 2 }), /slot/)
        await assert.rejects(start({ gameName: { a: 1 } }), /game/)
    },
    async 'results are saved to my history with the replay, and nothing else changes'() {
        const before = structuredClone(db.read('users/me'))
        const { matchId, ticket } = await start({ playerSlot: 1 })
        assert.strictEqual(await report(ticket, 2), 'confirmed')
        assert.strictEqual(await report(ticket, 1, 2), 'confirmed')
        assert.strictEqual(await report(ticket, 1, 2), 'duplicate')
        const { player1Name, player2Name, player2Uid, p1Wins, p2Wins, replayId, mock, unconfirmedGames } = history(matchId)
        assert.deepStrictEqual(
            [player1Name, player2Name, player2Uid, p1Wins, p2Wins, replayId, mock, unconfirmedGames],
            ['Mock Opponent', 'Me', ME, 1, 1, 1798594993692, true, 0]
        )
        assert.deepStrictEqual(db.read('users/me'), before)
        assert.deepStrictEqual(
            [...db.docs.keys()].sort(),
            [`global-matches/${matchId}`, `recent-matches/${ME}/sessions/${matchId}`, 'replays/1798594993692', 'users/me']
        )
    },
    async 'I am told the Elo I would have got, adding up over the games of a match'() {
        const { matchId, ticket } = await start({ playerSlot: 1 })
        await report(ticket, 2)
        await report(ticket, 1, 2)
        await report(ticket, 1, 2)
        assert.deepStrictEqual(ratings, [
            { matchId, game: 1, players: [{ uid: ME, before: 1200, after: 1229, won: true, opponentName: 'Mock Opponent' }] },
            { matchId, game: 2, players: [{ uid: ME, before: 1229, after: 1226, won: false, opponentName: 'Mock Opponent' }] },
        ])
        assert.strictEqual(db.read('users/me').accountElo, 1200)
    },
    async 'someone else cannot use my ticket'() {
        const { ticket } = await start()
        await assert.rejects(report(ticket, 1, 1, 'stranger'), /ticket/)
    },
    async 'only I can see mock matches'() {
        seedRealMatches(5)
        const { matchId, ticket } = await start()
        await report(ticket, 1)
        assert.deepStrictEqual(await idsSeenBy(ME), [matchId, 'real-5'])
        assert.deepStrictEqual(await idsSeenBy('stranger'), ['real-5', 'real-4'])
        assert.deepStrictEqual(await idsSeenBy('stranger', 'real-4'), ['real-3', 'real-2'])
        assert.deepStrictEqual(await idsSeenBy('stranger', null, 'real-3'), ['real-5', 'real-4'])
        assert.deepStrictEqual(await idsSeenBy('stranger', 'real-1'), [])
        assert.strictEqual((await api.getUserMatches(ME, 2, null, null, 'stranger')).totalMatches, 5)
        assert.ok(await api.getGlobalSet(ME, matchId, ME))
        assert.strictEqual(await api.getGlobalSet(ME, matchId, 'stranger'), null)
    },
}

async function main() {
    await new Promise((resolve) => appliance.listen(0, '127.0.0.1', resolve))
    process.env.VNEW_REPLAY_SESSION_PORT = String(appliance.address().port)
    api = {
        ...require('../express-server/mockMatches'),
        ...require('../express-server/matchResults'),
        ...require('../express-server/firebaseCalls'),
    }
    console.warn = () => {}
    const log = console.log
    console.log = () => {}
    let failed = 0
    for (const [name, test] of Object.entries(tests)) {
        db.docs.clear()
        db.seed('users/me', { uid: ME, userName: 'Me', accountElo: 1200 })
        requests.length = 0
        ratings.length = 0
        answer = granted(1798594993692)
        try {
            await test()
            log(`PASS ${name}`)
        } catch (error) {
            failed++
            console.error(`FAIL ${name}`, error)
        }
    }
    log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`)
    process.exit(failed ? 1 : 0)
}

main()
