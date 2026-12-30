require('./fixtures/stub-keys')
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const Module = require('module')
const express = require('express')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')
const { createMatchTicket } = require('../shared/match-ticket')

const SECRET = 'stub-match-secret-'.repeat(2)
const ME = 'LcPLpfKXB0ON0UoIP9esWe73UJu2'
const DAY = 24 * 60 * 60 * 1000
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-test-'))
process.env.VNEW_REPLAY_DIR = dir
process.env.VNEW_REPLAY_MAX_BYTES = '1000'

let db
let api
let base
let nextId
const load = Module._load
Module._load = function (request, ...rest) {
    if (request === 'firebase-admin/firestore') {
        return {
            getFirestore: () => ({ collection: (name) => db.collection(name), runTransaction: (work) => db.runTransaction(work) }),
            FieldValue,
        }
    }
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
    if (request === 'axios') return { post: async () => {} }
    return load.call(this, request, ...rest)
}

function record(id, { size = 40, isFinished = true, age = 0 } = {}) {
    const bytes = Buffer.alloc(size, 7)
    bytes.writeBigUInt64LE(BigInt(isFinished ? size : 0), size - 8)
    const file = path.join(dir, `${id}.replay`)
    fs.writeFileSync(file, bytes)
    const time = new Date(Date.now() - age)
    fs.utimesSync(file, time, time)
    return bytes
}
const isKept = (id) => fs.existsSync(path.join(dir, `${id}.replay`))

/** Saves a match the way the app does. The loser reports it, so it counts straight away. */
async function play(p1, p2, { replayId = nextId++, game = 1, mock, matchId = `match-${replayId}`, ...file } = {}) {
    if (file.recorded !== false) record(replayId, file)
    const ticket = createMatchTicket({ matchId, uid: p1, peerUid: p2, slot: 0, ranked: false, replayId, mock }, SECRET)
    const raw = JSON.stringify({ 'p1-win': false, 'p2-win': true, 'player1-char': 2, 'player2-char': 11, 'player1-super': 0, 'player2-super': 2 })
    assert.strictEqual(await api.reportMatchResult({ ticket, game, matchData: { raw } }, p1), 'confirmed')
    return replayId
}
const post = (route, body) =>
    fetch(`${base}/replays/${route}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const list = async (uid, options) => (await post('list', { idToken: uid, ...options })).json()
const idsFor = async (uid, options) => (await list(uid, options)).matches.map((match) => match.replay.id)
const open = (uid, replayId, watch) => post('file', { idToken: uid, replayId, watch })
const viewsOf = async (replayId) => (await list('kuro')).matches.find((match) => match.replay.id === replayId).replay.views

const tests = {
    async 'finished matches are listed newest first with their score'() {
        const [first, second] = [await play('kuro', 'kuma'), await play('kuma', 'daigo', { size: 64 })]
        const { matches } = await list('stranger')
        assert.deepStrictEqual(matches.map((match) => match.replay), [{ id: second, views: 0, size: 64 }, { id: first, views: 0, size: 40 }])
        const { player1Name, player2Name, p1Wins, p2Wins, sessionId, id, viewers } = matches[1]
        assert.deepStrictEqual([player1Name, player2Name, p1Wins, p2Wins, id, viewers], ['Kuro', 'Kuma', 0, 1, sessionId, undefined])
    },
    async 'more games update the same replay and keep its views'() {
        const id = await play('kuro', 'kuma')
        await open('stranger', id, true)
        await play('kuro', 'kuma', { replayId: id, game: 2 })
        const { matches } = await list('kuro')
        assert.deepStrictEqual([matches.length, matches[0].p2Wins, matches[0].replay.views], [1, 2, 1])
        assert.deepStrictEqual(db.read(`replays/${id}`).viewers, ['stranger'])
    },
    async 'recordings that are still running or missing are left out'() {
        await play('kuro', 'kuma', { isFinished: false })
        await play('kuro', 'kuma', { recorded: false })
        const tiny = await play('kuro', 'kuma')
        fs.writeFileSync(path.join(dir, `${tiny}.replay`), 'x')
        assert.deepStrictEqual(await idsFor('kuro'), [])
        record(tiny)
        assert.deepStrictEqual(await idsFor('kuro'), [tiny])
    },
    async 'searching finds either player, typos included'() {
        const [a, b] = [await play('kuro', 'kuma'), await play('kuma', 'daigo')]
        assert.deepStrictEqual(await idsFor('x', { query: 'diago' }), [b])
        assert.deepStrictEqual(await idsFor('x', { query: 'KUMA' }), [b, a])
        assert.deepStrictEqual(await idsFor('x', { query: 'nobody' }), [])
        assert.deepStrictEqual(await idsFor('x', { query: { a: 1 }, cursor: {} }), [b, a])
    },
    async 'long lists come in pages'() {
        const ids = []
        for (let i = 0; i < 45; i++) ids.unshift(await play('kuro', 'kuma'))
        const seen = []
        let cursor = null
        let pages = 0
        do {
            const page = await list('x', { cursor })
            seen.push(...page.matches.map((match) => match.replay.id))
            cursor = page.nextCursor
            pages++
        } while (cursor)
        assert.deepStrictEqual([seen, pages], [ids, 3])
    },
    async 'watching sends the file and counts each account once'() {
        const id = await play('kuro', 'kuma')
        const res = await open('stranger', id, true)
        assert.deepStrictEqual(Buffer.from(await res.arrayBuffer()), fs.readFileSync(path.join(dir, `${id}.replay`)))
        assert.strictEqual(res.headers.get('x-replay-views'), '1')
        await Promise.all([open('stranger', id, true), open('kuma', id, true), open('kuma', id, true)])
        await open('daigo', id, false)
        assert.strictEqual(await viewsOf(id), 2)
        assert.strictEqual(db.read(`replays/${id}`).viewers.length, 2)
    },
    async 'replays need an account and a real id'() {
        await play('kuro', 'kuma')
        assert.strictEqual((await post('list', {})).status, 403)
        assert.strictEqual((await open(undefined, 1)).status, 403)
        for (const id of [123, '../../etc/passwd', null, { a: 1 }]) assert.strictEqual((await open('kuro', id)).status, 404)
    },
    async 'mock replays are only mine'() {
        const id = await play(ME, 'mock-opponent', { mock: true })
        assert.deepStrictEqual(await idsFor(ME), [id])
        assert.deepStrictEqual(await idsFor('stranger'), [])
        assert.strictEqual((await open('stranger', id, true)).status, 404)
        assert.strictEqual((await open(ME, id, true)).status, 200)
    },
    async 'match history says which matches have a replay'() {
        const [ready, running] = [await play('kuro', 'kuma'), await play('kuro', 'kuma', { isFinished: false })]
        const { matches } = await api.getUserMatches('kuro')
        const shown = (await api.withReplays([...matches, { id: 'old' }])).map(({ replayId, replay }) => [replayId, replay])
        assert.deepStrictEqual(
            shown.sort((a, b) => a[0] - b[0]).slice(0, 2),
            [[ready, { id: ready, views: 0, size: 40 }], [running, undefined]]
        )
    },
    async 'replays are deleted after a week'() {
        const old = await play('kuro', 'kuma', { replayId: Date.now() - 8 * DAY, age: 8 * DAY })
        const recent = await play('kuro', 'kuma', { age: 6 * DAY })
        fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep')
        assert.deepStrictEqual(await idsFor('kuro'), [recent, old])
        await api.removeOldReplays()
        assert.deepStrictEqual([isKept(old), isKept(recent), db.read(`replays/${old}`)], [false, true, undefined])
        assert.deepStrictEqual(await idsFor('kuro'), [recent])
        assert.ok(fs.existsSync(path.join(dir, 'notes.txt')))
        assert.ok(db.read(`global-matches/match-${old}`))
    },
    async 'the oldest go first when space runs out, but never one being recorded'() {
        const age = 2 * 60 * 60 * 1000
        const running = await play('kuro', 'kuma', { size: 400 })
        const [oldest, middle, newest] = [
            await play('kuro', 'kuma', { size: 400, age }),
            await play('kuro', 'kuma', { size: 400, age }),
            await play('kuro', 'kuma', { size: 400, age }),
        ]
        await api.removeOldReplays()
        assert.deepStrictEqual([running, oldest, middle, newest].map(isKept), [true, false, true, true])
    },
    async 'a missing folder deletes nothing'() {
        const id = await play('kuro', 'kuma')
        fs.renameSync(dir, `${dir}-gone`)
        await assert.rejects(api.removeOldReplays(), /ENOENT/)
        fs.renameSync(`${dir}-gone`, dir)
        assert.deepStrictEqual(await idsFor('kuro'), [id])
    },
}

async function main() {
    const log = console.log
    console.log = () => {}
    let failed = 0
    for (const [name, test] of Object.entries(tests)) {
        db = createFirestore()
        nextId = Date.now() - 1_000_000
        for (const [uid, userName] of [['kuro', 'Kuro'], ['kuma', 'Kuma'], ['daigo', 'Daigo'], [ME, 'Me']]) {
            db.seed(`users/${uid}`, { uid, userName, accountElo: 1200 })
        }
        for (const file of fs.readdirSync(dir)) fs.rmSync(path.join(dir, file))
        for (const key of Object.keys(require.cache)) if (/express-server/.test(key)) delete require.cache[key]
        api = { ...require('../express-server/replays'), ...require('../express-server/matchResults'), ...require('../express-server/firebaseCalls') }
        const app = express()
        app.use(express.json())
        api.registerReplayRoutes(app)
        const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
        base = `http://127.0.0.1:${server.address().port}`
        try {
            await test()
            log(`PASS ${name}`)
        } catch (error) {
            failed++
            console.error(`FAIL ${name}`, error)
        }
        server.close()
        server.closeAllConnections()
    }
    fs.rmSync(dir, { recursive: true, force: true })
    log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`)
    process.exit(failed ? 1 : 0)
}

main()
