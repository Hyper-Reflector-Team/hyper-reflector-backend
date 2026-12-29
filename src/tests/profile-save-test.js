require('./fixtures/stub-keys')
const assert = require('assert')
const Module = require('module')
const { createFirestore, FieldValue } = require('./fixtures/fake-firestore')

let db
let gravatarFails = false
const load = Module._load
Module._load = function (request, ...rest) {
    if (request === 'firebase-admin/firestore') {
        return { getFirestore: () => ({ collection: (name) => db.collection(name) }), FieldValue }
    }
    if (request === 'gravatar.js') {
        return {
            resolve: async (email) => {
                if (gravatarFails) throw new Error('offline')
                return `https://gravatar.test/${email}`
            },
        }
    }
    return load.call(this, request, ...rest)
}
const { updateOwnProfile, validateUserName } = require('../express-server/profile')

const PUBLIC = { title: 'Contender', bgColor: '#111', color: '#222', border: '#333' }
const GRANTED = { title: 'Champion', bgColor: '#444', color: '#555', border: '#666' }
const user = () => db.read('users/doc')
const save = (data) => updateOwnProfile('p1', data)

async function refused(data, message) {
    const before = structuredClone(user())
    await assert.rejects(save(data), (error) => error.constructor.name === 'InvalidRequestError' && error.message === message)
    assert.deepStrictEqual(user(), before)
}

const tests = {
    async 'a new name is saved with its alias and search form'() {
        await save({ userName: '  New Name ' })
        const { userName, userNameLower, knownAliases } = user()
        assert.deepStrictEqual(
            { userName, userNameLower, knownAliases },
            { userName: 'New Name', userNameLower: 'new name', knownAliases: ['Old!', 'New Name'] }
        )
    },
    async 'bad names are refused'() {
        for (const userName of ['', ' ', 'a', 'x'.repeat(17), 'bad!', '<b>hi</b>', 'line\nbreak', 5, null, {}]) {
            await refused({ userName }, 'invalid-user-name')
            assert.throws(() => validateUserName(userName), /invalid-user-name/)
        }
    },
    async 'an old name that breaks the rules stays until changed'() {
        await save({ userName: 'Old!', userTitle: PUBLIC })
        assert.strictEqual(user().userName, 'Old!')
        assert.strictEqual(user().userTitle.title, 'Contender')
    },
    async 'public and granted titles are saved with the stored colours'() {
        for (const title of [PUBLIC, GRANTED]) {
            await save({ userTitle: { title: title.title, bgColor: 'url(evil)' } })
            assert.deepStrictEqual(user().userTitle, title)
        }
    },
    async 'other titles are refused'() {
        for (const userTitle of [{ title: 'Admin' }, { title: '' }, {}, null, 'Champion', { title: { a: 1 } }]) {
            await refused({ userTitle }, 'title-not-available')
        }
        db.docs.delete('titles/data')
        await refused({ userTitle: PUBLIC }, 'title-not-available')
    },
    async 'one bad field saves nothing'() {
        await refused({ userName: 'Fine', userTitle: { title: 'Admin' } }, 'title-not-available')
    },
    async 'everything else is ignored'() {
        const before = structuredClone(user())
        await save({
            winStreak: 99, accountElo: 3000, elo: 3000, countryCode: 'zz', pingLat: 1, role: 'admin', userProfilePic: 'x',
            knownAliases: [], assignedFlairs: [PUBLIC], uid: 'p2',
        })
        assert.deepStrictEqual(user(), before)
    },
    async 'the gravatar email sets the picture'() {
        await save({ gravEmail: 'a@b.test' })
        assert.strictEqual(user().userProfilePic, 'https://gravatar.test/a@b.test')
        gravatarFails = true
        await save({ gravEmail: 'c@d.test' })
        gravatarFails = false
        assert.deepStrictEqual([user().gravEmail, user().userProfilePic], ['c@d.test', null])
        await refused({ gravEmail: 5 }, 'invalid-gravatar')
        await refused({ gravEmail: 'x'.repeat(101) }, 'invalid-gravatar')
    },
    async 'missing data and accounts are refused'() {
        await refused(undefined, 'invalid-user-data')
        await assert.rejects(updateOwnProfile('nobody', { userName: 'Fine' }), /account-not-found/)
    },
}

async function main() {
    let failed = 0
    for (const [name, test] of Object.entries(tests)) {
        db = createFirestore()
        db.seed('titles/data', { titles: [PUBLIC] })
        db.seed('users/doc', {
            uid: 'p1', userName: 'Old!', accountElo: 1200, winStreak: 1, countryCode: 'us', knownAliases: ['Old!'],
            assignedFlairs: [GRANTED],
        })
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
