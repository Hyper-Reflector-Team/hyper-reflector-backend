const assert = require('assert')
const Module = require('module')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')

let db = createFirestore()
// Modules look their collections up once, so each call goes to whichever database the running test uses.
const currentCollection = (name) => new Proxy({}, { get: (_target, key) => (...args) => db.collection(name)[key](...args) })
const load = Module._load
Module._load = function (request, ...rest) {
    if (request !== 'firebase-admin/firestore') return load.call(this, request, ...rest)
    return { getFirestore: () => ({ collection: currentCollection }), FieldValue }
}

const PLAYERS = 120
const countries = ['US', 'JP', 'fr']

function seed() {
    db = createFirestore()
    for (let i = 0; i < PLAYERS; i++) {
        const user = { uid: `u${i}`, userName: `n${i}`, userEmail: `p${i}@mail.test`, countryCode: countries[i % 3], pingLat: 1 }
        db.seed(`users/p${i}@mail.test`, { ...user, accountElo: 1000 + (i % 7) * 50, totalWins: i % 11, totalGames: 20 })
    }
}
const { getLeaderboard } = require('../express-server/leaderboard')
const { fillLeaderboardFields } = require('../scripts/fill-leaderboard-fields')

async function everyPage(options) {
    const entries = []
    let cursor = null
    do {
        const page = await getLeaderboard({ ...options, cursor })
        entries.push(...page.entries)
        cursor = page.nextCursor
    } while (cursor)
    return entries
}
const refused = (options, message) =>
    assert.rejects(getLeaderboard(options), (error) => error.constructor.name === 'InvalidRequestError' && message.test(error.message))

const tests = {
    async 'every player appears once, best first, even with ties'() {
        for (const [sortBy, field] of [['elo', 'accountElo'], ['wins', 'totalWins']]) {
            const entries = await everyPage({ sortBy })
            assert.strictEqual(new Set(entries.map((entry) => entry.user.uid)).size, PLAYERS)
            assert.strictEqual(entries.length, PLAYERS)
            const values = entries.map((entry) => entry.stats[field])
            assert.deepStrictEqual(values, [...values].sort((a, b) => b - a))
        }
    },
    async 'a page reads only the players it shows'() {
        await getLeaderboard({ sortBy: 'elo' })
        assert.strictEqual(db.reads, 26)
        const { nextCursor } = await getLeaderboard({ sortBy: 'wins' })
        db.reads = 0
        await getLeaderboard({ sortBy: 'wins', cursor: nextCursor })
        assert.strictEqual(db.reads, 27)
    },
    async 'the last page has no cursor'() {
        const page = await getLeaderboard({ limit: 50, country: 'jp' })
        assert.strictEqual(page.entries.length, PLAYERS / 3)
        assert.strictEqual(page.nextCursor, null)
    },
    async 'the country filter covers everyone and ignores case'() {
        for (const country of ['us', 'JP', 'FR']) {
            const entries = await everyPage({ sortBy: 'wins', country, limit: 7 })
            assert.strictEqual(entries.length, PLAYERS / 3)
            assert(entries.every((entry) => entry.user.countryCode.toUpperCase() === country.toUpperCase()))
        }
    },
    async 'no email or location is ever sent'() {
        const text = JSON.stringify([await getLeaderboard({}), await getLeaderboard({ sortBy: 'wins' })])
        assert(!text.includes('@') && !text.includes('pingLat'))
    },
    async 'bad requests are refused'() {
        await refused({ sortBy: 'userEmail' }, /unknown leaderboard/)
        await refused({ sortBy: '__proto__' }, /unknown leaderboard/)
        await refused({ cursor: 25 }, /invalid cursor/)
        await refused({ cursor: 'nobody' }, /invalid cursor/)
        await refused({ country: ['US', 'JP'] }, /invalid country/)
        await refused({ country: 'USA' }, /invalid country/)
        assert.strictEqual((await getLeaderboard({ limit: 5000 })).entries.length, 50)
        assert.strictEqual((await getLeaderboard({ limit: -5 })).entries.length, 1)
    },
    async 'the script only counts until told to write'() {
        db.seed('users/old@mail.test', { uid: 'old', userName: 'old' })
        db.seed('player-stats/old', { totalWins: 40, totalGames: 60 })
        db.seed('users/u1@mail.test', { uid: 'drift', accountElo: 1300, totalWins: 1, totalGames: 1 })
        db.seed('player-stats/drift', { totalWins: 5, totalGames: 9 })
        for (let i = 0; i < PLAYERS; i++) db.seed(`player-stats/u${i}`, { totalWins: i % 11, totalGames: 20 })
        const counts = await fillLeaderboardFields(db)
        assert.deepStrictEqual(counts, { players: PLAYERS + 2, withoutUid: 0, needElo: 1, needTotals: 2, updated: 0 })
        assert.strictEqual(db.read('users/old@mail.test').accountElo, undefined)

        assert.strictEqual((await fillLeaderboardFields(db, { write: true })).updated, 2)
        assert.deepStrictEqual(db.read('users/old@mail.test'), { uid: 'old', userName: 'old', accountElo: 1200, totalWins: 40, totalGames: 60 })
        assert.strictEqual(db.read('users/u1@mail.test').accountElo, 1300)
        assert.strictEqual((await getLeaderboard({ sortBy: 'wins' })).entries[0].user.uid, 'old')
        assert.strictEqual((await fillLeaderboardFields(db, { write: true })).updated, 0)
    },
}

;(async () => {
    let failed = 0
    for (const [name, test] of Object.entries(tests)) {
        seed()
        try {
            await test()
            console.log(`PASS  ${name}`)
        } catch (error) {
            failed++
            console.log(`FAIL  ${name}\n`, error)
        }
    }
    console.log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`)
    process.exitCode = failed ? 1 : 0
})()
