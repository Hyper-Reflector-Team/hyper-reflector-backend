require('./fixtures/stub-keys')
const assert = require('assert')
const Module = require('module')
const express = require('express')
const { randomUUID } = require('crypto')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')

const db = createFirestore()
const notices = []
const load = Module._load
Module._load = function (request, ...rest) {
    if (request === 'firebase-admin/firestore') return { getFirestore: () => db, FieldValue }
    if (request === 'axios') return { post: async (url, body) => void notices.push([url.split('/internal/')[1], body]) }
    if (request === 'firebase-admin/auth') {
        return {
            getAuth: () => ({
                verifyIdToken: async (token) => {
                    if (!token) throw new Error('invalid token')
                    return { uid: token }
                },
            }),
        }
    }
    return load.call(this, request, ...rest)
}
console.log = ((log) => (text, ...rest) => /^(PASS|FAIL)/.test(text) && log(text, ...rest))(console.log)

const NAMES = { org: 'Organizer', kuro: 'Kuro', kuma: 'Kuma', umehara: 'Daigo Umehara', dash: 'the_real-Ken', p5: 'Five', p6: 'Six' }
for (const [uid, userName] of Object.entries(NAMES)) {
    db.seed(`users/${uid}@mail.test`, { uid, userName, userEmail: `${uid}@mail.test`, countryCode: 'JP', accountElo: 1300, pingLat: 5 })
}
const { allowWebsite, registerTournamentRoutes } = require('../express-server/tournamentRoutes')
const { searchUsers } = require('../express-server/firebaseCalls')
const { searchPlayers, rememberPlayer } = require('../express-server/playerNames')

const app = express()
app.use(['/tournament', '/tournaments'], allowWebsite)
app.use(express.json())
registerTournamentRoutes(app)
let base

const get = async (path) => {
    const res = await fetch(base + path)
    return { status: res.status, ...(await res.json()) }
}
const post = async (user, path, body = {}) => {
    const res = await fetch(`${base}/tournament/${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: user, ...body }),
    })
    return { status: res.status, ...(await res.json()) }
}
const ok = async (request) => {
    const result = await request
    assert.strictEqual(result.status, 200, result.error)
    return result
}
const refused = async (request, status, message) => {
    const result = await request
    assert.strictEqual(result.status, status, JSON.stringify(result))
    assert.match(result.error, message)
}

async function setUp(format = 'single-elim', names = [], extra = {}) {
    const { tournament } = await ok(post('org', 'create', { name: 'Cup', format, ...extra }))
    const t = {
        id: tournament.id,
        as: (user, path, body) => post(user, path, { tournamentId: tournament.id, ...body }),
        org: (path, body) => t.as('org', path, body),
        view: () => ok(get(`/tournaments/${tournament.id}`)),
        names: async () => (await t.view()).registrations.map((r) => r.userName),
        uid: async (name) => (await t.view()).registrations.find((r) => r.userName === name).uid,
        ready: async () => (await t.view()).matches.find((m) => m.status === 'ready'),
    }
    for (const name of names) await ok(t.org('add-player', { name }))
    return t
}
const history = (uid, id) => db.read(`tournament-history/${uid}/entries/${id}`)

const tests = {
    async 'anyone can view tournaments, without private details'() {
        const t = await setUp()
        await ok(t.as('kuro', 'register'))
        await ok(t.org('generate-bracket')).catch(() => {})
        const view = await t.view()
        assert.deepStrictEqual(Object.keys(view.registrations[0]).sort(), [
            'accountElo', 'countryCode', 'isCheckedIn', 'isDisqualified', 'isGuest', 'isMock', 'registeredAt', 'seed', 'uid', 'userName',
        ])
        const list = await ok(get('/tournaments?limit=5'))
        assert.strictEqual(list.tournaments.find((x) => x.id === t.id).registrationCount, 1)
        assert(!/mail\.test|pingLat/.test(JSON.stringify([view, list])))
        await refused(get('/tournaments/missing'), 404, /not found/)
        await refused(get('/tournaments/a%2Fb'), 404, /not found/)
    },
    async 'watching does not read the database again until something changes'() {
        const t = await setUp('single-elim', ['A', 'B'])
        await t.view()
        await ok(get('/tournaments'))
        db.reads = 0
        for (let i = 0; i < 20; i++) await Promise.all([t.view(), get('/tournaments')])
        assert.strictEqual(db.reads, 0)
        await ok(t.org('add-player', { name: 'C' }))
        assert.deepStrictEqual(await t.names(), ['A', 'B', 'C'])
    },
    async 'only the organizer can run a tournament, and nobody can when signed out'() {
        const t = await setUp('single-elim', ['A', 'B', 'C', 'D'])
        const before = JSON.stringify([...db.docs])
        const actions = {
            update: { name: 'Mine' }, 'add-player': { name: 'X' }, 'add-mock-players': { count: 2 }, 'remove-player': { uid: await t.uid('A') },
            'set-seeds': { uids: [] }, 'generate-bracket': {}, start: {}, pause: {}, resume: {}, cancel: {}, delete: {},
            'assign-slot': { matchId: 'w-r1-m1', slotNum: 1 },
            'report-match': { matchId: 'w-r1-m1', winnerUid: 'a' }, 'revert-match': { matchId: 'w-r1-m1' },
            'rename-player': { uid: await t.uid('A'), userName: 'X' }, 'link-player': { uid: await t.uid('A'), accountUid: 'kuma' },
            'set-check-in': { open: true }, 'check-in': { uid: await t.uid('A'), isCheckedIn: true }, 'remove-absent': {}, 'add-co-organizer': { uid: 'kuma' },
            'remove-co-organizer': { uid: 'kuma' }, 'unlink-player': { uid: await t.uid('A'), userName: 'X', newUid: `guest-${randomUUID()}` }, disqualify: { uid: await t.uid('A') }, 'bring-back': { uid: await t.uid('A') },
        }
        for (const [path, body] of Object.entries(actions)) {
            await refused(t.as('kuro', path, body), 403, /Only the organizer/)
            await refused(t.as('', path, body), 403, /unauthorized/)
        }
        for (const path of ['create', 'register', 'withdraw', 'search-players']) await refused(t.as('', path), 403, /unauthorized/)
        assert.strictEqual(JSON.stringify([...db.docs]), before)
    },
    async 'players check in, and the rest can be removed'() {
        const t = await setUp('single-elim', ['A', 'B'])
        for (const uid of ['kuro', 'kuma']) await ok(t.as(uid, 'register'))
        const tick = (user, uid, isCheckedIn = true) => t.as(user, 'check-in', { uid, isCheckedIn })
        const present = async () => (await t.view()).registrations.filter((r) => r.isCheckedIn).map((r) => r.userName)
        await refused(tick('kuro', 'kuro'), 400, /not open/)
        await refused(t.org('remove-absent'), 400, /not open/)
        await refused(t.org('set-check-in', { open: 'yes' }), 400, /true or false/)
        await ok(t.org('set-check-in', { open: true }))
        await refused(t.org('remove-absent'), 400, /Nobody has checked in/)
        await ok(tick('kuro', 'kuro'))
        await refused(tick('kuro', 'kuma'), 403, /Only the organizer/)
        await refused(tick('p5', 'p5'), 404, /Player not found/)
        await refused(tick('kuro', 'kuro', 1), 400, /true or false/)
        await ok(tick('org', await t.uid('A')))
        await ok(t.as('dash', 'register'))
        assert.deepStrictEqual(await present(), ['A', 'Kuro', 'the_real-Ken'])
        await ok(t.org('add-mock-players', { count: 1 }))
        await ok(t.org('generate-bracket'))
        await ok(t.org('link-player', { uid: await t.uid('A'), accountUid: 'umehara' }))
        await ok(tick('kuro', 'kuro', false))
        await ok(t.org('remove-absent'))
        assert.deepStrictEqual(await t.names(), ['Daigo Umehara', 'the_real-Ken', 'Mock Player 6'])
        assert(!/Kuro|Kuma|"B"/.test(JSON.stringify((await t.view()).matches)))
        await ok(t.org('start'))
        assert.strictEqual((await t.view()).tournament.isCheckInOpen, false)
        await refused(tick('umehara', 'umehara'), 400, /in progress/)
    },
    async 'co-organizers can run it, but not end it or choose others'() {
        const t = await setUp('single-elim', ['A', 'B'])
        const add = (uid, user = 'org') => t.as(user, 'add-co-organizer', { uid })
        await refused(add('org'), 400, /already runs/)
        await refused(add('nobody'), 404, /not found/)
        await ok(add('kuro'))
        await refused(add('kuro'), 400, /already runs/)
        assert.deepStrictEqual((await t.view()).tournament.coOrganizers, [{ uid: 'kuro', userName: 'Kuro' }])
        await ok(t.as('kuro', 'update', { name: 'Ours' }))
        await ok(t.as('kuro', 'start'))
        const match = await t.ready()
        for (const path of ['cancel', 'delete']) await refused(t.as('kuro', path), 403, /Only the organizer/)
        await refused(add('kuma', 'kuro'), 403, /Only the organizer/)
        await ok(add('kuma'))
        await refused(t.as('kuro', 'remove-co-organizer', { uid: 'kuma' }), 403, /Only the organizer/)
        await ok(t.as('kuma', 'remove-co-organizer', { uid: 'kuma' }))
        await ok(t.as('kuro', 'report-match', { matchId: match.id, winnerUid: match.slot1.uid }))
        await ok(t.org('remove-co-organizer', { uid: 'kuro' }))
        await refused(t.as('kuro', 'revert-match', { matchId: match.id }), 403, /Only the organizer/)
        for (const uid of ['kuro', 'kuma', 'umehara', 'dash', 'p5']) await ok(add(uid))
        await refused(add('p6'), 400, /up to 5/)
    },
    async 'unlisted tournaments are only found with the link'() {
        await refused(post('org', 'create', { name: 'Cup', format: 'single-elim', unlisted: 'yes' }), 400, /true or false/)
        const ids = async (path = '/tournaments') => (await ok(get(path))).tournaments.map((x) => x.id)
        const own = async (user) => (await ok(post(user, 'own-unlisted'))).tournaments
        const older = await setUp('single-elim')
        const hidden = []
        for (let i = 0; i < 3; i++) hidden.push(await setUp('single-elim', ['A'], { unlisted: true }))
        for (const t of hidden) assert.strictEqual((await t.view()).tournament.unlisted, true)
        assert.deepStrictEqual(await ids('/tournaments?limit=1'), [older.id])
        const seen = []
        for (let cursor = ''; cursor !== null; ) {
            const page = await ok(get(`/tournaments?limit=2&cursor=${cursor}`))
            seen.push(...page.tournaments.map((x) => x.id))
            assert(!hidden.some((t) => t.id === page.nextCursor))
            cursor = page.nextCursor
        }
        assert(seen.includes(older.id) && !hidden.some((t) => seen.includes(t.id)))
        assert.strictEqual(new Set(seen).size, seen.length)
        assert.deepStrictEqual((await own('org')).map((x) => [x.id, x.registrationCount]), [...hidden].reverse().map((t) => [t.id, 1]))
        assert.deepStrictEqual(await own('kuro'), [])
        await ok(hidden[0].org('add-co-organizer', { uid: 'kuro' }))
        assert.deepStrictEqual((await own('kuro')).map((x) => x.id), [hidden[0].id])
        await refused(post('', 'own-unlisted'), 403, /unauthorized/)
        await ok(hidden[0].org('update', { unlisted: false }))
        assert((await ids('/tournaments?limit=5')).includes(hidden[0].id))
        for (const t of [older, ...hidden]) await ok(t.org('delete'))
    },
    async 'manual seeds decide the bracket, also after it was made'() {
        const t = await setUp('single-elim', ['A', 'B', 'C', 'D', 'E'])
        const uids = Object.fromEntries((await t.view()).registrations.map((r) => [r.userName, r.uid]))
        const seed = (order) => t.org('set-seeds', { uids: [...order].map((name) => uids[name]) })
        await ok(seed('EDCBA'))
        assert.deepStrictEqual(await t.names(), ['E', 'D', 'C', 'B', 'A'])
        await ok(t.org('generate-bracket'))
        const firstRound = async () =>
            (await t.view()).matches
                .filter((m) => m.round === 1)
                .sort((a, b) => a.matchIndex - b.matchIndex)
                .map((m) => `${m.slot1.userName ?? '-'}${m.slot2.userName ?? '-'}`)
        assert.deepStrictEqual(await firstRound(), ['E-', 'BA', 'D-', 'C-'])
        await ok(seed('ABCDE'))
        assert.deepStrictEqual(await firstRound(), ['A-', 'DE', 'B-', 'C-'])
        assert.deepStrictEqual((await t.view()).registrations.map((r) => r.seed), [1, 2, 3, 4, 5])
        await ok(t.org('start'))
        await refused(seed('EDCBA'), 400, /in progress/)
    },
    async 'a seed order that is out of date still keeps everyone'() {
        const t = await setUp('single-elim', ['A', 'B', 'C'])
        const b = await t.uid('B')
        await ok(t.org('set-seeds', { uids: [b, b, 'left-already', null, { a: 1 }] }))
        assert.deepStrictEqual(await t.names(), ['B', 'A', 'C'])
        await ok(t.org('add-player', { name: 'Late' }))
        assert.deepStrictEqual(await t.names(), ['B', 'A', 'C', 'Late'])
        await refused(t.org('set-seeds', { uids: 'abc' }), 400, /must be a list/)
    },
    async 'fewer players leave no matches behind'() {
        const t = await setUp('double-elim', ['A', 'B', 'C', 'D', 'E'])
        await ok(t.org('generate-bracket'))
        await ok(t.org('remove-player', { uid: await t.uid('E') }))
        const { matches } = await t.view()
        assert.strictEqual(matches.length, 6)
        assert(matches.every((m) => m.slot1?.userName !== 'E' && m.slot2?.userName !== 'E'))
        await ok(t.org('remove-player', { uid: await t.uid('D') }))
        await refused(t.org('remove-player', { uid: await t.uid('C') }), 400, /at least 3/)
        assert.strictEqual((await t.view()).registrations.length, 3)
    },
    async 'adding accounts and guests'() {
        const t = await setUp('single-elim', [], { maxParticipants: 3 })
        await ok(t.org('add-player', { uid: 'kuro' }))
        const [kuro] = (await t.view()).registrations
        assert.deepStrictEqual([kuro.userName, kuro.countryCode, kuro.accountElo, kuro.isGuest], ['Kuro', 'JP', 1300, false])
        await refused(t.org('add-player', { uid: 'kuro' }), 400, /already in/)
        await refused(t.as('kuro', 'register'), 400, /Already registered/)
        await refused(t.org('add-player', { uid: 'nobody' }), 404, /User not found/)
        for (const name of ['', '  ', undefined]) await refused(t.org('add-player', { name }), 400, /Enter a player name/)
        await refused(t.org('add-player', { name: 'x'.repeat(33) }), 400, /up to 32/)
        await refused(t.org('add-player', { name: { a: 1 } }), 400, /up to 32/)
        await ok(t.org('add-player', { name: ' Walk-in ' }))
        await refused(t.org('add-player', { name: 'walk-IN' }), 400, /already in/)
        await ok(t.org('add-player', { name: 'Third' }))
        await refused(t.org('add-player', { name: 'Fourth' }), 400, /full/)
        await refused(t.as('kuma', 'register'), 400, /full/)
        await refused(t.org('update', { maxParticipants: 2 }), 400, /lower than/)
        await ok(t.as('kuro', 'withdraw'))
        assert.deepStrictEqual(await t.names(), ['Walk-in', 'Third'])
        await ok(t.org('generate-bracket'))
        await refused(t.as('kuro', 'register'), 400, /seeding/)
    },
    async 'mock players stop at the limit'() {
        const t = await setUp('round-robin')
        await ok(t.org('add-mock-players', { count: 60 }))
        assert.strictEqual((await t.view()).registrations.length, 24)
        await refused(t.org('add-mock-players', { count: 1 }), 400, /full/)
        await ok(t.org('start'))
        assert.strictEqual((await t.view()).matches.length, 276)
    },
    async 'players can sign up at the same time without passing the limit'() {
        const t = await setUp('single-elim', [], { maxParticipants: 2 })
        const results = await Promise.all(['kuro', 'kuma', 'umehara', 'dash'].map((uid) => t.as(uid, 'register')))
        assert.strictEqual(results.filter((r) => r.status === 200).length, 2)
        assert.strictEqual((await t.view()).registrations.length, 2)
    },
    async 'swapping players, and playing every format to the end'() {
        for (const format of ['single-elim', 'double-elim', 'round-robin']) {
            const t = await setUp(format, ['Guest'])
            for (const uid of ['kuro', 'kuma', 'umehara', 'p5']) await ok(t.as(uid, 'register'))
            await ok(t.org('start'))
            const first = await t.ready()
            if (format !== 'round-robin') {
                const other = ['kuro', 'p5'].find((uid) => uid !== first.slot1.uid)
                await ok(t.org('assign-slot', { matchId: first.id, slotNum: 1, uid: other }))
                await ok(t.org('assign-slot', { matchId: first.id, slotNum: 1, uid: first.slot1.uid }))
            }
            await refused(t.org('report-match', { matchId: first.id, winnerUid: 'dash' }), 400, /not a participant/)
            await ok(t.org('report-match', { matchId: first.id, winnerUid: first.slot1.uid }))
            await refused(t.org('assign-slot', { matchId: first.id, slotNum: 1, uid: 'dash' }), 404, /Player not found/)
            await ok(t.org('revert-match', { matchId: first.id }))
            let last
            for (let match = await t.ready(); match; match = await t.ready()) {
                last = match.id
                await ok(t.org('report-match', { matchId: match.id, winnerUid: match.slot2.uid }))
            }
            assert.strictEqual((await t.view()).tournament.status, 'completed')
            assert.strictEqual(history('kuro', t.id).participantCount, 5)
            assert.strictEqual([...db.docs.keys()].filter((key) => key.endsWith(`/entries/${t.id}`)).length, 4)
            await ok(t.org('revert-match', { matchId: last }))
            assert.strictEqual((await t.view()).tournament.status, 'in_progress')
            assert.strictEqual(history('kuro', t.id), undefined)
        }
    },
    async 'the bracket type can change until there are results'() {
        const t = await setUp('single-elim', ['A', 'B', 'C', 'D'])
        const change = (format) => t.org('update', { format })
        const types = async () => [...new Set((await t.view()).matches.map((m) => m.bracketType))].sort()
        await ok(change('double-elim'))
        assert.deepStrictEqual([(await t.view()).tournament.format, await types()], ['double-elim', []])
        await ok(t.org('generate-bracket'))
        await ok(change('round-robin'))
        assert.deepStrictEqual(await types(), ['round-robin'])
        assert.strictEqual((await t.view()).matches.length, 6)
        await refused(change('swiss'), 400, /Unknown format/)
        await refused(t.as('kuro', 'update', { format: 'single-elim' }), 403, /Only the organizer/)
        await ok(t.org('start'))
        await ok(change('single-elim'))
        const { id, slot1 } = await t.ready()
        await ok(t.org('report-match', { matchId: id, winnerUid: slot1.uid }))
        await refused(change('double-elim'), 400, /once results are in/)
        await ok(t.org('update', { name: 'Renamed', format: 'single-elim' }))
        await ok(t.org('revert-match', { matchId: id }))
        await ok(change('double-elim'))
        await ok(t.org('cancel'))
        await refused(change('single-elim'), 400, /once results are in/)

        const big = await setUp('single-elim')
        await ok(big.org('add-mock-players', { count: 25 }))
        await refused(big.org('update', { format: 'round-robin' }), 400, /up to 24/)
        const two = await setUp('single-elim', ['A', 'B'])
        await ok(two.org('generate-bracket'))
        await refused(two.org('update', { format: 'double-elim' }), 400, /at least 3/)
        assert.strictEqual((await two.view()).tournament.format, 'single-elim')
    },
    async 'scores are checked, kept, and removed with the result'() {
        const t = await setUp('double-elim', ['A', 'B', 'C', 'D'], { bestOf: 3, finalsBestOf: 5 })
        const report = (match, slotNum, score) =>
            t.org('report-match', { matchId: match.id, winnerUid: match[`slot${slotNum}`].uid, score })
        await ok(t.org('start'))
        const first = await t.ready()
        const bad = [[3, 1], [1, 2], [2, 2], [2, -1], [2, 0.5], [2], ['2', 0], 'x', { 0: 2, 1: 0 }, [2, null]]
        for (const score of bad) await refused(report(first, 1, score), 400, /needs 2 games in a best of 3/)
        await ok(report(first, 2, [1, 2]))
        const find = async (id) => (await t.view()).matches.find((m) => m.id === id)
        assert.deepStrictEqual((await find(first.id)).score, [1, 2])
        await ok(t.org('revert-match', { matchId: first.id }))
        assert.strictEqual((await find(first.id)).score, null)
        for (let match = await t.ready(); match; match = await t.ready()) {
            const isFinal = ['w-r2-m1', 'l-r2-m1', 'gf1'].includes(match.id)
            await refused(report(match, 1, isFinal ? [2, 0] : [3, 0]), 400, /The winner needs/)
            await ok(match.id === 'gf1' ? report(match, 1) : report(match, 1, isFinal ? [3, 2] : [2, 1]))
        }
        assert.strictEqual((await find('gf1')).score, null)

        const single = await setUp('single-elim', ['A', 'B'])
        await ok(single.org('start'))
        const only = await single.ready()
        const reportSingle = (score) => single.org('report-match', { matchId: only.id, winnerUid: only.slot1.uid, score })
        for (const score of [[9, 9], [0, 1], [100, 1], [2, -1], [1, 0.5], [1], 'x']) {
            await refused(reportSingle(score), 400, /needs more games than the other player/)
        }
        for (const score of [[3, 1], [99, 98], null]) {
            await ok(reportSingle(score))
            assert.deepStrictEqual((await single.view()).matches[0].score, score)
            await ok(single.org('revert-match', { matchId: only.id }))
        }
        for (const length of [0, 2, 9, '3', null]) await refused(t.org('update', { bestOf: length }), 400, /Unknown match length/)
        await refused(t.org('update', { finalsBestOf: 4 }), 400, /Unknown match length/)
        await ok(t.org('update', { finalsBestOf: null }))
    },
    async 'a player can be renamed in the tournament only, at any time'() {
        const t = await setUp('single-elim', ['A'])
        await ok(t.org('add-player', { uid: 'kuro' }))
        const rename = (userName, uid = 'kuro') => t.org('rename-player', { uid, userName })
        await ok(rename('  Kuro 2\u200b '))
        assert.deepStrictEqual(await t.names(), ['A', 'Kuro 2'])
        for (const name of ['', '  ', null, '\u200b']) await refused(rename(name), 400, /Enter a player name/)
        await refused(rename('x'.repeat(33)), 400, /up to 32/)
        await refused(rename({ a: 1 }), 400, /up to 32/)
        await refused(rename('a'), 400, /already in this tournament/)
        await refused(rename('B', 'nobody'), 404, /not found/)
        await ok(t.org('start'))
        await ok(rename('K'))
        const { matches } = await t.view()
        assert.deepStrictEqual([matches[0].slot1.userName, matches[0].slot2.userName], ['A', 'K'])
        await ok(t.org('report-match', { matchId: matches[0].id, winnerUid: 'kuro' }))
        await ok(rename('Kay'))
        assert.strictEqual((await t.view()).matches[0].slot2.userName, 'Kay')
        assert.strictEqual(db.read('users/kuro@mail.test').userName, 'Kuro')
    },
    async 'an account can take over a player with all their results, and be taken off again'() {
        const t = await setUp('single-elim', ['A', 'B', 'C'])
        const a = await t.uid('A')
        const link = (uid, accountUid) => t.org('link-player', { uid, accountUid })
        await ok(t.org('start'))
        const play = async (slot = 'slot1') => {
            const match = await t.ready()
            await ok(t.org('report-match', { matchId: match.id, winnerUid: match[slot].uid, score: slot === 'slot1' ? [3, 1] : [1, 3] }))
        }
        await play()
        const before = await t.view()
        await refused(link('nobody', 'kuro'), 404, /Player not found/)
        await refused(link(a, 'nobody'), 404, /User not found/)
        await ok(link(a, 'kuro'))
        await refused(link(await t.uid('B'), 'kuro'), 400, /already in this tournament/)
        await refused(link('kuro', 'kuro').then((r) => (r.status === 200 ? { status: 400, error: 'same' } : r)), 400, /same/)
        let view = await t.view()
        assert.deepStrictEqual(view.registrations.map((r) => r.userName), ['Kuro', 'B', 'C'])
        assert.strictEqual(view.registrations[0].isGuest, false)
        assert.strictEqual(view.registrations[0].countryCode, 'JP')
        const swapped = JSON.parse(JSON.stringify(before.matches).replaceAll(a, 'kuro').replaceAll('"A"', '"Kuro"'))
        assert.deepStrictEqual(view.matches, swapped)
        while (await t.ready()) await play()
        assert.strictEqual((await t.view()).tournament.status, 'completed')
        const placed = history('kuro', t.id)
        assert.ok(placed)

        await ok(link('kuro', 'kuma'))
        // The stand-in database counts on between two times saved together.
        assert.deepStrictEqual({ ...history('kuma', t.id), completedAt: 0 }, { ...placed, completedAt: 0 })
        assert(history('kuma', t.id).completedAt - placed.completedAt <= 1)
        assert(!history('kuro', t.id))
        const unlink = (userName, newUid = `guest-${randomUUID()}`) => t.org('unlink-player', { uid: 'kuma', userName, newUid })
        await refused(unlink('b'), 400, /already in this tournament/)
        for (const bad of ['umehara', null, 'guest-x']) await refused(unlink('A', bad), 400, /newUid is not valid/)
        await ok(unlink('A'))
        assert(!history('kuma', t.id))
        view = await t.view()
        assert(!/kuma|kuro/i.test(JSON.stringify([view.registrations, view.matches])))
        assert.deepStrictEqual(await t.names(), ['A', 'B', 'C'])
        assert.strictEqual(view.tournament.status, 'completed')
    },
    async 'accounts show their code, picture and title'() {
        await rememberPlayer({ uid: 'umehara', tag: '4821' })
        const t = await setUp('single-elim', ['A'])
        await ok(t.org('add-player', { uid: 'umehara' }))
        await ok(t.org('add-player', { uid: 'kuma' }))
        await searchPlayers('x')
        const userTitle = { title: 'The Beast', color: '#fff', bgColor: '#000', border: '' }
        await rememberPlayer({ uid: 'umehara', tag: '4821', userProfilePic: 'https://pictures.test/u.png', userTitle })
        await ok(t.org('generate-bracket'))
        const shown = async () => (await t.view()).registrations.map((r) => [r.tag, r.userProfilePic, r.userTitle])
        const nothing = [undefined, undefined, undefined]
        assert.deepStrictEqual(await shown(), [nothing, ['4821', 'https://pictures.test/u.png', userTitle], nothing])
        assert.deepStrictEqual(Object.keys((await searchPlayers('#4821'))[0]), ['uid', 'userName', 'countryCode', 'tag', 'userProfilePic', 'userTitle'])
        await rememberPlayer({ uid: 'umehara', userProfilePic: null })
        await ok(t.org('start'))
        assert.deepStrictEqual(await shown(), [nothing, ['4821', undefined, userTitle], nothing])
    },
    async 'players can be disqualified and brought back, which can end and reopen the tournament'() {
        const t = await setUp('single-elim', ['A'])
        await ok(t.org('add-player', { uid: 'kuro' }))
        const act = (path, uid = 'kuro') => t.org(path, { uid })
        await refused(act('disqualify'), 400, /while the tournament is registration open/)
        await ok(t.org('start'))
        await refused(act('disqualify', 'nobody'), 400, /already out/)
        await refused(act('disqualify', { a: 1 }), 400, /already out/)
        await refused(act('bring-back'), 400, /was not disqualified/)
        await ok(act('disqualify'))
        let view = await t.view()
        assert.strictEqual(view.tournament.status, 'completed')
        assert.strictEqual(view.matches[0].forfeit, true)
        assert.deepStrictEqual(view.registrations.map((r) => r.isDisqualified), [false, true])
        assert.strictEqual(history('kuro', t.id).note, 'Disqualified')
        await ok(act('bring-back'))
        view = await t.view()
        assert.strictEqual(view.tournament.status, 'in_progress')
        assert.strictEqual(view.matches[0].status, 'ready')
        assert(!history('kuro', t.id))
        await ok(t.org('pause'))
        await ok(act('disqualify'))
        await refused(t.org('update', { format: 'round-robin' }), 400, /once results are in/)
    },
    async 'only links to Twitch and YouTube are kept'() {
        const t = await setUp('single-elim', [], { streams: ['twitch.tv/SomeOne?x=1', 'https://youtu.be/jfKfPfyJRdk?t=5'] })
        const streams = async () => (await t.view()).tournament.streams
        assert.deepStrictEqual(await streams(), ['https://www.twitch.tv/someone', 'https://www.youtube.com/watch?v=jfKfPfyJRdk'])
        const bad = ['https://evil.test/twitch.tv/a', 'https://twitch.tv.evil.test/abc', 'javascript:alert(1)', 'https://www.twitch.tv/directory',
            'https://www.youtube.com/@someone/live', 'https://user@evil.test', '', null, 5, { a: 1 }, 'x'.repeat(400)]
        for (const link of bad) await refused(t.org('update', { streams: [link] }), 400, /Twitch or YouTube/)
        await refused(t.org('update', { streams: 'twitch.tv/abc' }), 400, /up to 4/)
        await refused(t.org('update', { streams: Array(5).fill('twitch.tv/abc') }), 400, /up to 4/)
        await refused(t.as('kuro', 'update', { streams: [] }), 403, /Only the organizer/)
        await ok(t.org('update', { streams: ['twitch.tv/abc', 'https://m.twitch.tv/ABC'] }))
        assert.deepStrictEqual(await streams(), ['https://www.twitch.tv/abc'])
        await ok(t.org('update', { streams: [] }))
        assert.deepStrictEqual(await streams(), [])
    },
    async 'details are checked'() {
        const create = (details) => post('org', 'create', { name: 'Cup', format: 'single-elim', ...details })
        await refused(create({ name: ' ' }), 400, /name is required/)
        await refused(create({ name: undefined }), 400, /name is required/)
        await refused(create({ name: 'x'.repeat(49) }), 400, /up to 48/)
        await refused(create({ description: 'x'.repeat(201) }), 400, /up to 200/)
        for (const country of ['jp', 'Japan', 5, ['JP'], '']) await refused(create({ country }), 400, /Unknown country/)
        await refused(create({ format: 'constructor' }), 400, /Unknown format/)
        await refused(create({ startDate: 'soon' }), 400, /not a date/)
        await refused(create({ startDate: '2001-01-01T00:00:00Z' }), 400, /in the future/)
        for (const maxParticipants of [1, 257, 2.5, '8']) await refused(create({ maxParticipants }), 400, /from 2 to 256/)
        const t = await setUp()
        await ok(t.org('update', { name: 'New', status: 'completed', organizerUid: 'kuro' }))
        const { tournament } = await t.view()
        assert.deepStrictEqual([tournament.name, tournament.status, tournament.organizerUid], ['New', 'registration_open', 'org'])
        const country = async () => (await t.view()).tournament.country
        assert.strictEqual(await country(), null)
        await ok(t.org('update', { country: 'US' }))
        await ok(t.org('update', { name: 'Newer' }))
        assert.strictEqual(await country(), 'US')
        await ok(t.org('update', { country: null }))
        assert.strictEqual(await country(), null)
    },
    async 'every change is announced to open apps, refused ones are not'() {
        const t = await setUp()
        notices.length = 0
        await ok(t.as('kuro', 'register'))
        await refused(t.as('kuro', 'register'), 400, /Already/)
        assert.deepStrictEqual(notices, [['tournament-changed', { tournamentId: t.id }]])
    },
    async 'the player search finds near misses, without private details'() {
        const { users, nextCursor } = await searchUsers('umehra', 25)
        assert.deepStrictEqual([users[0].uid, users[0].accountElo, nextCursor], ['umehara', 1300, null])
        assert(!/mail\.test|pingLat/.test(JSON.stringify(users)))
        assert.strictEqual((await searchUsers('ku', 1)).users.length, 1)
        for (const query of ['', undefined, 'zzzzzz']) assert.deepStrictEqual((await searchUsers(query)).users, [])
    },
    async 'pools can be turned on and off until there are results'() {
        const names = Array.from({ length: 20 }, (_, i) => `G${i}`)
        const t = await setUp('double-elim', names, { poolSize: 8 })
        const pools = async () => new Set((await t.view()).matches.map((m) => m.pool)).size
        assert.strictEqual((await t.view()).tournament.poolSize, 8)
        await ok(t.org('generate-bracket'))
        assert.strictEqual(await pools(), 5)
        await ok(t.org('update', { poolSize: null }))
        assert.strictEqual(await pools(), 1)
        await ok(t.org('update', { poolSize: 16 }))
        assert.strictEqual(await pools(), 3)
        await ok(t.org('start'))
        const { id, slot1 } = await t.ready()
        await ok(t.org('report-match', { matchId: id, winnerUid: slot1.uid }))
        await refused(t.org('update', { poolSize: 8 }), 400, /once results are in/)
        await ok(t.org('update', { name: 'Renamed', poolSize: 16 }))
        for (const poolSize of [7, '8', 0, {}]) await refused(t.org('update', { poolSize }), 400, /Unknown pool size/)
    },
    async 'a player can have five unfinished tournaments at once'() {
        const create = (user) => post(user, 'create', { name: 'Cup', format: 'single-elim' })
        const made = await Promise.all(Array.from({ length: 8 }, () => create('kuma')))
        assert.strictEqual(made.filter((r) => r.status === 200).length, 5)
        await refused(create('kuma'), 400, /up to 5 tournaments at once/)
        await ok(create('kuro'))
        await ok(post('kuma', 'cancel', { tournamentId: made.find((r) => r.status === 200).tournament.id }))
        await ok(create('kuma'))
        await refused(create('kuma'), 400, /up to 5 tournaments at once/)
    },
    async 'deleting removes everything but the placements of players'() {
        const t = await setUp('single-elim', ['A'])
        const other = await setUp('single-elim', ['B', 'C'])
        await ok(t.as('kuro', 'register'))
        await ok(t.org('start'))
        const { id, slot1 } = await t.ready()
        await ok(t.org('report-match', { matchId: id, winnerUid: slot1.uid }))
        assert(history('kuro', t.id))
        await t.view()
        await ok(get('/tournaments'))
        notices.length = 0
        await ok(t.org('delete'))
        await refused(get(`/tournaments/${t.id}`), 404, /not found/)
        assert(!(await ok(get('/tournaments'))).tournaments.some((x) => x.id === t.id))
        assert.deepStrictEqual([...db.docs.keys()].filter((path) => path.startsWith(`tournaments/${t.id}`)), [])
        assert(history('kuro', t.id))
        assert.strictEqual(notices.length, 1)
        assert.strictEqual((await other.view()).registrations.length, 2)
        await refused(t.org('delete'), 404, /not found/)
    },
    async 'searching finds near misses'() {
        const search = async (query) => (await ok(post('org', 'search-players', { query }))).players.map((p) => p.userName)
        assert.strictEqual((await search('kuor'))[0], 'Kuro')
        assert.deepStrictEqual(await search('KU'), ['Kuma', 'Kuro'])
        assert.deepStrictEqual(await search('umehra'), ['Daigo Umehara'])
        assert.deepStrictEqual(await search('daigoumehra'), ['Daigo Umehara'])
        assert.deepStrictEqual(await search('real ken'), ['the_real-Ken'])
        for (const query of ['', ' ', 'zzzz', null, 5, {}, ['kuro']]) assert.deepStrictEqual(await search(query), [])
        assert.deepStrictEqual(Object.keys((await searchPlayers('kuro'))[0]).sort(), ['countryCode', 'uid', 'userName'])
        await rememberPlayer({ uid: 'kuro', userName: 'Shiro' })
        await rememberPlayer({ uid: 'new', userName: 'Newcomer' })
        await rememberPlayer({ uid: 'new', countryCode: 'FR' })
        assert.deepStrictEqual(await search('shrio'), ['Shiro'])
        assert.deepStrictEqual(await searchPlayers('newcomer'), [{ uid: 'new', userName: 'Newcomer', countryCode: 'FR' }])
        db.reads = 0
        await search('kuma')
        assert.strictEqual(db.reads, 0)
    },
    async 'only the website may call from a browser'() {
        const preflight = (origin, path = '/tournament/create') => fetch(base + path, { method: 'OPTIONS', headers: { Origin: origin } })
        const allowed = await preflight('https://hyper-reflector.com')
        assert.strictEqual(allowed.status, 204)
        assert.strictEqual(allowed.headers.get('access-control-allow-origin'), 'https://hyper-reflector.com')
        assert.strictEqual((await preflight('https://evil.test')).headers.get('access-control-allow-origin'), null)
        assert.strictEqual((await preflight('https://hyper-reflector.com', '/other')).headers.get('access-control-allow-origin'), null)
    },
}

const server = app.listen(0, async () => {
    base = `http://127.0.0.1:${server.address().port}`
    let failures = 0
    for (const [name, run] of Object.entries(tests)) {
        // Tournaments of earlier tests do not count towards the limit.
        for (const [path, doc] of db.docs) if (/^tournaments\/[^/]+$/.test(path)) doc.status = 'completed'
        try {
            await run()
            console.log(`PASS  ${name}`)
        } catch (error) {
            failures++
            console.log(`FAIL  ${name}\n      ${error.stack}`)
        }
    }
    process.exit(failures ? 1 : 0)
})
