require('./fixtures/stub-keys')
const assert = require('assert')
const Module = require('module')
const express = require('express')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')

const db = createFirestore()
const notified = []
const load = Module._load
Module._load = function (request, ...rest) {
    if (request === 'firebase-admin/firestore') return { getFirestore: () => db, FieldValue }
    if (request === 'axios') return { post: async (_url, body) => void notified.push(body.uid) }
    if (request === 'firebase-admin/auth') {
        const verifyIdToken = async (uid) => {
            if (!uid) throw new Error('invalid token')
            return { uid }
        }
        return { getAuth: () => ({ verifyIdToken }) }
    }
    return load.call(this, request, ...rest)
}
console.log = ((log) => (text, ...rest) => /^(PASS|FAIL)/.test(text) && log(text, ...rest))(console.log)

const { profileSeenBy, logDeletedMessage, registerModerationRoutes } = require('../express-server/moderation')
const { getUserData, searchUsers } = require('../express-server/firebaseCalls')
const { registerTournamentRoutes } = require('../express-server/tournamentRoutes')

const app = express()
app.use(express.json())
registerModerationRoutes(app)
registerTournamentRoutes(app)
let base
const MINUTE = 60_000

async function post(user, path, body = {}) {
    const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: user, ...body }),
    })
    return { status: res.status, ...(await res.json()) }
}
async function expect(status, request, error) {
    const result = await request
    assert.strictEqual(result.status, status, JSON.stringify(result))
    if (error) assert.strictEqual(result.error, error)
    return result
}
const user = (uid) => db.read(`users/${uid}`)
const log = async () => (await post('owner', '/mod/log')).entries
const ban = (by, targetUid, more = {}) => post(by, '/mod/ban', { targetUid, minutes: 1440, reason: 'cheating', ...more })
const mute = (by, targetUid, more = {}) => post(by, '/mod/mute', { targetUid, minutes: 10, ...more })
const view = async (viewer, uid) => profileSeenBy(viewer, await getUserData(uid))

const tests = {
    async 'only owners add and remove moderators'() {
        for (const by of ['mod', 'player', 'old-admin']) await expect(403, post(by, '/admin/set-moderator', { targetUid: 'other', isModerator: true }), 'not-allowed')
        await expect(200, post('owner', '/admin/set-moderator', { targetUid: 'other', isModerator: true }))
        assert.strictEqual(user('other').role, 'moderator')
        await expect(200, post('other', '/mod/list'))
        await expect(200, post('owner-2', '/admin/set-moderator', { targetUid: 'other', isModerator: false }))
        await expect(403, post('other', '/mod/list'))
        assert.deepStrictEqual((await log()).slice(0, 2).map((entry) => entry.action), ['remove-moderator', 'add-moderator'])
    },
    async 'nobody becomes an owner through the database'() {
        db.seed('users/sneaky', { uid: 'sneaky', userName: 'Sneaky', role: 'owner' })
        await expect(403, post('sneaky', '/admin/set-moderator', { targetUid: 'other', isModerator: true }))
        await expect(403, post('sneaky', '/mod/list'))
    },
    async 'only owners give priority'() {
        await expect(403, post('mod', '/admin/set-priority', { targetUid: 'other', isPriority: true }))
        await expect(200, post('owner', '/admin/set-priority', { targetUid: 'other', isPriority: true }))
        assert.strictEqual(user('other').isPriority, true)
    },
    async 'players cannot use any of it'() {
        for (const path of ['player', 'mute', 'unmute', 'ban', 'unban', 'list', 'log']) {
            await expect(403, post('player', `/mod/${path}`, { targetUid: 'other', minutes: 1440, reason: 'x' }), 'not-allowed')
        }
        await expect(403, post(undefined, '/mod/list'))
    },
    async 'moderators act on players only, owners on moderators too'() {
        for (const target of ['mod', 'mod-2', 'owner']) {
            await expect(403, ban('mod', target), 'not-allowed')
            await expect(403, mute('mod', target), 'not-allowed')
        }
        await expect(403, ban('owner', 'owner'))
        await expect(403, ban('owner', 'owner-2'))
        await expect(403, post('owner', '/admin/set-moderator', { targetUid: 'owner-2', isModerator: true }))
        await expect(200, mute('mod', 'other'))
        await expect(200, mute('owner', 'mod-2'))
        await expect(403, post('mod', '/mod/unmute', { targetUid: 'mod-2' }))
        await expect(200, post('owner', '/mod/unmute', { targetUid: 'mod-2' }))
    },
    async 'lengths and reasons are checked'() {
        for (const minutes of [0, -5, 1, '1440', undefined, 1e9]) await expect(400, ban('mod', 'other', { minutes }), 'invalid-duration')
        for (const reason of ['', '  ', undefined, 5]) await expect(400, ban('mod', 'other', { reason }), 'reason-required')
        await expect(404, ban('mod', 'missing'), 'account-not-found')
        await expect(404, ban('mod', { a: 1 }))
        await ban('mod', 'other', { reason: 'x'.repeat(500) })
        assert.strictEqual(db.read('moderation/other').ban.reason.length, 200)
    },
    async 'a ban keeps the player out of everything until it is lifted'() {
        await expect(200, post('player', '/tournament/search-players', { query: 'ot' }))
        notified.length = 0
        await expect(200, ban('mod', 'player'))
        assert.deepStrictEqual(notified, ['player'])
        const refused = await expect(403, post('player', '/tournament/search-players', { query: 'ot' }), 'banned')
        assert.strictEqual(refused.reason, 'cheating')
        assert.ok(Math.abs(refused.until - Date.now() - 1440 * MINUTE) < 5000 && !refused.byName)
        const { players } = await post('mod', '/mod/list')
        assert.deepStrictEqual(players.map(({ uid, ban }) => [uid, ban.byName]), [['player', 'Mod']])
        await expect(200, post('mod', '/mod/unban', { targetUid: 'player' }))
        await expect(200, post('player', '/tournament/search-players', { query: 'ot' }))
        assert.deepStrictEqual((await post('mod', '/mod/list')).players, [])
    },
    async 'bans and mutes end by themselves, or never'() {
        await ban('mod', 'player')
        await mute('mod', 'other', { minutes: null })
        const now = Date.now
        Date.now = () => now() + 1441 * MINUTE
        try {
            await expect(200, post('player', '/tournament/search-players', { query: 'ot' }))
            assert.deepStrictEqual((await post('mod', '/mod/list')).players.map(({ uid }) => uid), ['other'])
        } finally {
            Date.now = now
        }
    },
    async 'a mute and a ban do not replace each other'() {
        await mute('mod', 'other', { reason: 'spam' })
        await ban('mod', 'other')
        await post('mod', '/mod/unban', { targetUid: 'other' })
        const player = await post('mod', '/mod/player', { targetUid: 'other' })
        assert.strictEqual(player.mute.reason, 'spam')
        assert.strictEqual(player.ban, null)
        assert.strictEqual(player.canModerate, true)
    },
    async 'banning a moderator takes the role away'() {
        await expect(200, ban('owner', 'mod-2'))
        assert.strictEqual(user('mod-2').role, 'user')
        await expect(400, post('owner', '/admin/set-moderator', { targetUid: 'mod-2', isModerator: true }), 'player-banned')
    },
    async 'everything is logged, in pages'() {
        for (let i = 0; i < 20; i++) {
            await mute('mod', 'other', { reason: `r${i}` })
            await post('mod', '/mod/unmute', { targetUid: 'other' })
        }
        await logDeletedMessage({ byUid: 'mod', targetUid: 'other', targetName: 'Other', text: 'bad words' })
        const first = await post('mod', '/mod/log')
        assert.strictEqual(first.entries.length, 30)
        const { action, byName, targetName, reason } = first.entries[0]
        assert.deepStrictEqual([action, byName, targetName, reason], ['delete-message', 'Mod', 'Other', 'bad words'])
        const second = await post('mod', '/mod/log', { cursor: first.nextCursor })
        assert.strictEqual(new Set([...first.entries, ...second.entries].map(({ id }) => id)).size, 41)
        assert.strictEqual(second.nextCursor, null)
    },
    async 'a failed save changes nothing'() {
        db.failNextCommit = true
        await expect(500, ban('mod', 'player'))
        await expect(200, post('player', '/tournament/search-players', { query: 'ot' }))
        assert.strictEqual(db.read('moderation/player'), undefined)
    },
    async 'profiles show each viewer only what they may see'() {
        const [byPlayer, byMod, byOwner] = await Promise.all(['player', 'mod', 'owner'].map((viewer) => view(viewer, 'mod-2')))
        for (const profile of [byPlayer, byMod, byOwner]) {
            assert.strictEqual(profile.isModerator, true)
            assert.ok(!('role' in profile))
        }
        assert.ok(!('moderation' in byPlayer) && !('isPriority' in byPlayer) && !('isPriority' in byMod))
        assert.strictEqual(byMod.moderation.canModerate, false)
        assert.strictEqual(byOwner.moderation.canModerate, true)
        assert.strictEqual(byOwner.isPriority, false)
        assert.strictEqual((await view('mod', 'other')).moderation.canModerate, true)
        assert.strictEqual((await view('player', 'player')).isModerator, false)
        assert.ok(!('role' in (await view('player', 'player'))) && !('isPriority' in (await view('other', 'other'))))
        assert.ok((await searchUsers('mod', 5)).users.every((found) => !('role' in found)))
    },
}

async function main() {
    const server = app.listen(0, '127.0.0.1')
    await new Promise((resolve) => server.once('listening', resolve))
    base = `http://127.0.0.1:${server.address().port}`
    const roles = { mod: 'moderator', 'mod-2': 'moderator', 'old-admin': 'admin' }
    const names = { owner: 'Boss', 'owner-2': 'Boss two', mod: 'Mod', 'mod-2': 'Mod two', player: 'Player', other: 'Other', 'old-admin': 'Former' }
    let failed = 0
    for (const [name, test] of Object.entries(tests)) {
        for (const [uid, userName] of Object.entries(names)) db.docs.set(`users/${uid}`, { uid, userName, role: roles[uid] ?? 'user' })
        for (const uid of ['player', 'other', 'mod-2']) for (const kind of ['unban', 'unmute']) await post('owner', `/mod/${kind}`, { targetUid: uid })
        for (const path of [...db.docs.keys()]) if (path.startsWith('moderation')) db.docs.delete(path)
        try {
            await test()
            console.log(`PASS  ${name}`)
        } catch (error) {
            failed++
            console.log(`FAIL  ${name}\n${error.stack}`)
        }
    }
    process.exit(failed ? 1 : 0)
}

main()
