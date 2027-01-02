require('./fixtures/stub-keys')
const assert = require('assert')
const Module = require('module')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')

const db = createFirestore()
const load = Module._load
Module._load = function (request, ...rest) {
    if (request === 'firebase-admin/firestore') return { getFirestore: () => db, FieldValue }
    return load.call(this, request, ...rest)
}
for (const uid of ['a', 'b', 'c', 'd']) db.seed(`users/${uid}@mail.test`, { uid, userName: 'Dustin', userEmail: `${uid}@mail.test` })

const { getUserAccountByAuth, getUserData, searchUsers } = require('../express-server/firebaseCalls')
const { rememberPlayer, searchPlayers } = require('../express-server/playerNames')
const { giveTag } = require('../express-server/playerTags')
const { updateOwnProfile } = require('../express-server/profile')

const user = (uid) => db.read(`users/${uid}@mail.test`)
const found = async (query) => (await searchPlayers(query)).map(({ uid }) => uid)

const tests = {
    async 'looking a player up several times at once gives one tag'() {
        await searchPlayers('dustin')
        const [first, second, own] = await Promise.all([getUserData('a'), getUserData('a'), getUserAccountByAuth('a')])
        assert.match(first.tag, /^[1-9]\d{3}$/)
        assert.deepStrictEqual([second.tag, own.tag, user('a').tag], [first.tag, first.tag, first.tag])
        assert.deepStrictEqual(db.read(`player-tags/${first.tag}`), { uid: 'a' })
        assert.strictEqual([...db.docs.keys()].filter((path) => path.startsWith('player-tags/')).length, 1)
    },
    async 'it survives a new name and cannot be chosen'() {
        const { tag } = user('a')
        await updateOwnProfile('a', { userName: 'Renamed', tag: '1111' })
        assert.strictEqual((await getUserData('a')).tag, tag)
        await assert.rejects(updateOwnProfile('b', { userName: 'Renamed #1' }), /invalid-user-name/)
    },
    async 'a taken tag is never given twice, and longer ones follow'() {
        const taken = Number(user('a').tag)
        const tag = await giveTag('b', (min) => (min === 1000 ? taken : min))
        assert.strictEqual(tag, '10000')
        assert.strictEqual(db.read(`player-tags/${taken}`).uid, 'a')
        assert.strictEqual(await giveTag('b'), '10000')
    },
    async 'a failure still returns the player, and the next lookup tries again'() {
        db.failNextCommit = true
        const failed = await getUserData('c')
        assert.deepStrictEqual([failed.userName, failed.tag], ['Dustin', undefined])
        assert.match((await getUserData('c')).tag, /^\d{4}$/)
    },
    async 'unknown players get nothing'() {
        const before = db.docs.size
        assert.strictEqual(await getUserData('nobody'), null)
        assert.strictEqual(db.docs.size, before)
    },
    async 'players are found by tag'() {
        const { tag } = user('a')
        await rememberPlayer({ uid: 'a', userName: 'Renamed' })
        for (const query of [`#${tag}`, ` #${tag} `, `Dustin #${tag}`, `Renamed#${tag}`]) assert.deepStrictEqual(await found(query), ['a'])
        assert.strictEqual((await found(tag))[0], 'a')
        assert.deepStrictEqual(await found('#10000'), ['b'])
        for (const query of ['#', '#999999', '#x']) assert.deepStrictEqual(await found(query), [])
        assert.deepStrictEqual((await found('dustin')).sort(), ['b', 'c', 'd'])
        const [shown] = (await searchUsers(`#${tag}`)).users
        assert.deepStrictEqual([shown.userName, shown.tag], ['Renamed', tag])
        assert(!JSON.stringify(shown).includes('mail.test'))
    },
}

async function main() {
    console.warn = () => {}
    let failures = 0
    for (const [name, run] of Object.entries(tests)) {
        try {
            await run()
            console.log('PASS', name)
        } catch (error) {
            failures++
            console.log('FAIL', name, error)
        }
    }
    process.exit(failures ? 1 : 0)
}

main()
