require('./fixtures/stub-keys')
const assert = require('assert')
const Module = require('module')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')
const { createMatchTicket } = require('../shared/match-ticket')

const SECRET = 'stub-match-secret-'.repeat(2)
const HOUR = 60 * 60 * 1000
const notified = []
const ratings = []
let db

const load = Module._load
Module._load = function (request, ...rest) {
    if (request === 'firebase-admin/firestore') {
        return {
            getFirestore: () => ({ collection: (name) => db.collection(name), runTransaction: (work) => db.runTransaction(work) }),
            FieldValue,
        }
    }
    if (request === 'axios') return { post: async (url, body) => (url.endsWith('/ratings-changed') ? ratings.push(body) : notified.push(body.uid)) }
    return load.call(this, request, ...rest)
}
const { reportMatchResult } = require('../express-server/matchResults')

const ticketFor = (uid, options = {}) => {
    const slot = uid === 'p1' ? 0 : 1
    const claims = { matchId: 'match', uid, peerUid: slot ? 'p1' : 'p2', slot, ranked: false, ...options.claims }
    return createMatchTicket(claims, options.secret ?? SECRET, options.issued)
}

function body(uid, winner, { game = 1, raw, stats, ...options } = {}) {
    const data = {
        'p1-win': winner === 'p1', 'p2-win': winner === 'p2',
        'player1-char': 2, 'player2-char': 11, 'player1-super': 0, 'player2-super': 2,
        ...stats,
    }
    return { ticket: options.ticket ?? ticketFor(uid, options), game, matchData: { raw: raw ?? JSON.stringify(data) } }
}

const report = (uid, winner, options) => reportMatchResult(body(uid, winner, options), uid)
const elo = (uid) => db.read(`users/doc-${uid}`).accountElo
const history = (uid) => db.read(`recent-matches/${uid}/sessions/match`)
const session = () => db.read('global-matches/match')

function assertCounted(games) {
    const [first, second] = ['p1', 'p2'].map((uid) => db.read(`player-stats/${uid}`))
    assert.strictEqual(first?.totalGames ?? 0, games)
    assert.strictEqual(second?.totalGames ?? 0, games)
    for (const [uid, stats] of [['p1', first], ['p2', second]]) {
        const user = db.read(`users/doc-${uid}`)
        assert.deepStrictEqual([user.totalGames ?? 0, user.totalWins ?? 0], [stats?.totalGames ?? 0, stats?.totalWins ?? 0])
    }
    assert.strictEqual(db.read('global-stats/global-match-stats')?.globalNumberOfMatches ?? 0, games)
}

async function refused(promise, message) {
    const before = db.docs.size
    await assert.rejects(promise, (error) => error.constructor.name === 'InvalidRequestError' && message.test(error.message))
    assert.strictEqual(db.docs.size, before)
}

const tests = {
    async 'both players agreeing moves Elo once'() {
        assert.strictEqual(await report('p1', 'p1'), 'pending')
        assert.strictEqual(await report('p2', 'p1'), 'confirmed')
        assert.deepStrictEqual([elo('p1'), elo('p2')], [1216, 1184])
        assertCounted(1)
        assert.deepStrictEqual(notified, ['p1', 'p2'])
    },
    async 'both players are told how each confirmed game changed their Elo, once'() {
        await report('p1', 'p1')
        assert.deepStrictEqual(ratings, [])
        await report('p2', 'p1')
        await report('p2', 'p1')
        assert.deepStrictEqual(ratings, [{
            matchId: 'match',
            game: 1,
            players: [
                { uid: 'p1', before: 1200, after: 1216, won: true, opponentName: 'p2' },
                { uid: 'p2', before: 1200, after: 1184, won: false, opponentName: 'p1' },
            ],
        }])
        await report('p1', 'p2', { game: 2 })
        assert.deepStrictEqual(ratings[1].players.map(({ before, after }) => after - before), [-17, 17])
        assert.deepStrictEqual(ratings[1].players.map(({ after }) => after), [elo('p1'), elo('p2')])
    },
    async 'the loser reporting is enough, and the winner reporting later adds nothing'() {
        assert.strictEqual(await report('p1', 'p2'), 'confirmed')
        await report('p2', 'p2')
        assert.deepStrictEqual([elo('p1'), elo('p2')], [1184, 1216])
        assertCounted(1)
    },
    async 'only the winner reporting is shown as unconfirmed'() {
        await report('p2', 'p2')
        assert.deepStrictEqual([elo('p1'), elo('p2')], [1200, 1200])
        assertCounted(0)
        for (const uid of ['p1', 'p2']) {
            const { p1Wins, p2Wins, unconfirmedGames } = history(uid)
            assert.deepStrictEqual({ p1Wins, p2Wins, unconfirmedGames }, { p1Wins: 0, p2Wins: 0, unconfirmedGames: 1 })
        }
        assert.strictEqual(session().matches[0].unconfirmed, true)
    },
    async 'a later matching report clears the unconfirmed flag'() {
        await report('p2', 'p2')
        await report('p1', 'p2')
        assert.strictEqual(session().matches.length, 1)
        assert.strictEqual(session().matches[0].unconfirmed, false)
        assert.strictEqual(history('p1').unconfirmedGames, 0)
        assert.strictEqual(history('p1').p2Wins, 1)
    },
    async 'both players claiming the win changes nothing'() {
        await report('p1', 'p1')
        assert.strictEqual(await report('p2', 'p2'), 'conflict')
        assert.deepStrictEqual([elo('p1'), elo('p2')], [1200, 1200])
        assertCounted(0)
        assert.strictEqual(db.read('match-results/match-g1').status, 'conflict')
    },
    async 'a disagreement after a confirmed loss does not undo it'() {
        await report('p1', 'p2')
        assert.strictEqual(await report('p2', 'p1'), 'conflict')
        assert.deepStrictEqual([elo('p1'), elo('p2')], [1184, 1216])
        assertCounted(1)
        assert.strictEqual(db.read('match-results/match-g1').status, 'confirmed')
    },
    async 'repeated uploads count once'() {
        await Promise.all(Array.from({ length: 5 }, () => report('p1', 'p2')))
        assertCounted(1)
        await Promise.all(Array.from({ length: 5 }, () => report('p2', 'p2', { game: 2 })))
        assertCounted(1)
    },
    async 'simultaneous reports count once'() {
        await Promise.all([report('p1', 'p1'), report('p2', 'p1')])
        assertCounted(1)
    },
    async 'a failed save leaves nothing behind and can be retried'() {
        db.failNextCommit = true
        const before = db.docs.size
        await assert.rejects(report('p1', 'p2'), /commit failed/)
        assert.strictEqual(db.docs.size, before)
        assert.deepStrictEqual([elo('p1'), elo('p2')], [1200, 1200])
        assert.strictEqual(await report('p1', 'p2'), 'confirmed')
        assertCounted(1)
    },
    async 'games of a session stay in order with the right score and streaks'() {
        for (const [game, winner] of [[2, 'p1'], [1, 'p1'], [3, 'p2']]) {
            await report('p1', winner, { game })
            await report('p2', winner, { game })
        }
        assert.deepStrictEqual(session().matches.map((match) => match.game), [1, 2, 3])
        assert.deepStrictEqual([history('p1').p1Wins, history('p1').p2Wins], [2, 1])
        const { winStreak, longestWinStreak } = db.read('users/doc-p1')
        assert.deepStrictEqual({ winStreak, longestWinStreak }, { winStreak: 0, longestWinStreak: 2 })
        assert.deepStrictEqual(db.read('player-stats/p1').characters.Ryu, { picks: 3, superChoice: { 0: { wins: 2, losses: 1 } } })
    },
    async 'global stats credit the second player and count mirror matches twice'() {
        await report('p1', 'p2', { stats: { 'player2-char': 2, 'player2-super': 0 } })
        const { globalCharacterChoice, globalWinCount } = db.read('global-stats/global-match-stats')
        assert.deepStrictEqual(globalCharacterChoice.Ryu, { picks: 2, superChoice: { 0: { wins: 1, losses: 1 } } })
        assert.deepStrictEqual(globalWinCount, { 2: 1 })
    },
    async 'ranked matches move Elo too'() {
        await report('p1', 'p2', { claims: { ranked: true } })
        assert.strictEqual(elo('p2'), 1216)
    },
    async 'tickets that are missing, forged, stale or someone else\'s are refused'() {
        const invalid = /ticket/
        await refused(reportMatchResult({ ...body('p1', 'p2'), ticket: undefined }, 'p1'), invalid)
        await refused(report('p1', 'p2', { secret: 'x'.repeat(40) }), invalid)
        await refused(report('p1', 'p2', { issued: Date.now() - 13 * HOUR }), invalid)
        await refused(report('p1', 'p2', { ticket: ticketFor('p2') }), invalid)
        await refused(reportMatchResult(body('p1', 'p2'), 'stranger'), invalid)
    },
    async 'a long session can still report after its ticket expires'() {
        assert.strictEqual(await report('p1', 'p2', { issued: Date.now() - 6 * HOUR }), 'confirmed')
    },
    async 'players named in the request are ignored'() {
        await reportMatchResult({ ...body('p1', 'p2'), player1: 'victim', player2: 'p1', matchId: 'other' }, 'p1')
        assert.strictEqual(session().player1, 'p1')
        assert.strictEqual(elo('p1'), 1184)
    },
    async 'bad data is refused'() {
        for (const game of [0, 100, 1.5, '1', undefined, null]) {
            await refused(reportMatchResult({ ...body('p1', 'p2'), game }, 'p1'), /game number/)
        }
        await refused(reportMatchResult({ ...body('p1', 'p2'), matchData: null }, 'p1'), /match data/)
        await refused(report('p1', 'p2', { raw: 'x'.repeat(9000) }), /match data/)
        await refused(report('p1', 'nobody'), /winner/)
        await refused(report('p1', 'p1', { stats: { 'p2-win': true } }), /winner/)
        await refused(report('p1', 'p2', { stats: { 'player1-super': { a: 1 } } }), /player1-super/)
        db.docs.delete('users/doc-p2')
        await refused(report('p1', 'p2'), /account/)
    },
}

async function main() {
    let failed = 0
    console.warn = () => {}
    for (const [name, test] of Object.entries(tests)) {
        db = createFirestore()
        notified.length = 0
        ratings.length = 0
        for (const uid of ['p1', 'p2']) db.seed(`users/doc-${uid}`, { uid, userName: uid, accountElo: 1200 })
        try {
            await test()
            console.log(`PASS ${name}`)
        } catch (error) {
            failed++
            console.error(`FAIL ${name}`, error)
        }
    }
    console.log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`)
    process.exitCode = failed ? 1 : 0
}

main()
