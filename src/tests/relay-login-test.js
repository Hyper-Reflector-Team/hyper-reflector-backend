require('./fixtures/stub-keys')
const assert = require('assert')
const { mkdtempSync, rmSync, writeFileSync } = require('fs')
const { tmpdir } = require('os')
const { join } = require('path')
const Module = require('module')
const { createRelayLogin } = require('../shared/relay-login')

const MB = 1e6
const MINUTE = 60_000
const KEY = { turnKeyId: 'key-id', turnKeyApiToken: 'very-secret-token', accountId: 'account', analyticsToken: 'analytics-secret' }

const ME = 'LcPLpfKXB0ON0UoIP9esWe73UJu2'
const TOKEN = 'very-secret-token'
const LOGIN = { username: 'name', credential: 'pass' }
const ANSWER = { iceServers: [{ urls: ['stun:example'] }, { urls: ['turn:example'], ...LOGIN }] }
const folder = mkdtempSync(join(tmpdir(), 'relay-login-'))
const keyFile = join(folder, 'cloudflare.json')
const warnings = []
let request
let respond
let usage // what Cloudflare reports: [bytes sent to players, bytes from players], a function or null for no answer
let players // what Cloudflare reports for each player today
let usageAsked
let revoked
let clock
let tick

const answerWith = (body, status = 200) => () => new Response(JSON.stringify(body), { status })
const writeKey = (text) => writeFileSync(keyFile, text)
const reasonOf = (promise) => promise.then(() => assert.fail('it worked'), (err) => {
    assert.ok(!`${err.stack}${err.reason}`.includes(TOKEN), 'the error holds the key')
    assert.ok(!`${err.stack}${err.reason}`.includes(KEY.analyticsToken), 'the error holds the analytics token')
    return err.reason
})

const tests = {
    async 'explains a missing analytics token right after starting'() {
        writeKey(JSON.stringify({ ...KEY, accountId: undefined, analyticsToken: undefined }))
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /could not be checked/)
    },
    async 'asks Cloudflare for a login that runs out'() {
        assert.deepStrictEqual(await createRelayLogin(600, 'me', keyFile), LOGIN)
        assert.match(request.url, /\/keys\/key-id\/credentials\/generate-ice-servers$/)
        assert.strictEqual(request.options.headers.Authorization, `Bearer ${TOKEN}`)
        const { ttl, customIdentifier } = JSON.parse(request.options.body)
        assert.strictEqual(ttl, 600)
        assert.match(customIdentifier, /^[0-9a-f]{32}$/)
    },
    async 'also reads the older answer with one server'() {
        respond = answerWith({ iceServers: { urls: [], ...LOGIN } })
        assert.deepStrictEqual(await createRelayLogin(600, 'me', keyFile), LOGIN)
    },
    async 'a missing or broken key file is explained without asking Cloudflare'() {
        for (const text of ['', `{"turnKeyApiToken":"${TOKEN}`, '{}', `{"turnKeyId":"../x","turnKeyApiToken":"${TOKEN}"}`]) {
            writeKey(text)
            assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /not set up/)
        }
        assert.match(await reasonOf(createRelayLogin(600, 'me', join(folder, 'missing.json'))), /not set up/)
        assert.strictEqual(request, undefined)
    },
    async 'refusals, outages and odd answers never leak the key'() {
        respond = answerWith({ error: TOKEN }, 401)
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /status 401/)
        respond = () => { throw new Error(`failed for ${TOKEN}`) }
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /did not answer/)
        respond = answerWith({ iceServers: [] })
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /gave no login/)
    },
    async 'only test accounts can start a relayed mock match'() {
        const { startRelayTest } = require('../express-server/mockMatches')
        await assert.rejects(startRelayTest('stranger'), (err) => err.status === 403)
        assert.strictEqual(request, undefined)
        respond = answerWith({}, 500)
        await assert.rejects(startRelayTest(ME), (err) => err.status === 503)
    },
    async 'without a limit in the file, testing stops before 100 MB in both directions'() {
        usage = [50 * MB, 39 * MB]
        await createRelayLogin(600, 'me', keyFile)
        later(2)
        usage = [50 * MB, 40 * MB]
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /used up/)
    },
    async 'a monthly limit counts only what Cloudflare charges for'() {
        setLimit(900)
        usage = [809e9, 809e9]
        await createRelayLogin(600, 'me', keyFile)
        later(2)
        usage = [810e9, 0]
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /used up/)
        setLimit(0)
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /used up/)
        setLimit('900')
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /not set up/)
    },
    async 'asks about this month, and not for every login'() {
        await Promise.all([1, 2, 3].map(() => createRelayLogin(600, 'me', keyFile)))
        await createRelayLogin(600, 'me', keyFile)
        assert.strictEqual(usageAsked.length, 1)
        const day = new Date(clock).toISOString().slice(0, 10)
        assert.ok(usageAsked[0].includes(`date_geq: "${day.slice(0, 7)}-01", date_leq: "${day}"`), usageAsked[0])
        assert.ok(usageAsked[0].includes('accountTag: "account"'))
    },
    async 'no logins when the usage is unknown'() {
        writeKey(JSON.stringify({ ...KEY, analyticsToken: undefined }))
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /could not be checked/)
        writeKey(JSON.stringify(KEY))
        const odd = [
            null,
            () => ({ data: null, errors: [{ message: `no access for ${KEY.analyticsToken}` }] }),
            () => ({ data: { viewer: { accounts: [] } }, errors: null }),
            () => 'text',
            ['x', 1],
        ]
        for (usage of odd) assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /could not be checked/)
        assert.strictEqual(request, undefined)
    },
    async 'an older number helps through a short outage only'() {
        await createRelayLogin(600, 'me', keyFile)
        usage = null
        later(20)
        await createRelayLogin(600, 'me', keyFile)
        later(20)
        assert.match(await reasonOf(createRelayLogin(600, 'me', keyFile)), /could not be checked/)
    },
    async 'one player over the daily limit is cut off, and nobody else'() {
        setLimit(900)
        const labels = {}
        for (const uid of ['fair', 'heavy']) {
            respond = answerWith({ iceServers: [{ ...LOGIN, username: uid }] })
            await createRelayLogin(600, uid, keyFile)
            labels[uid] = JSON.parse(request.options.body).customIdentifier
        }
        assert.notStrictEqual(labels.fair, labels.heavy)
        const use = (uid, sent, received) => ({ dimensions: { customIdentifier: labels[uid] }, sum: { egressBytes: sent, ingressBytes: received } })
        players = [use('heavy', 1e9 - 2 * MB, MB), use('fair', 300 * MB, 300 * MB), { dimensions: null, sum: {} }]
        later(2)
        await tick()
        assert.deepStrictEqual(revoked, [])
        players[0] = use('heavy', 0, 1e9)
        later(2)
        await tick()
        assert.deepStrictEqual(revoked, ['heavy'])
        await assert.rejects(createRelayLogin(600, 'heavy', keyFile), (err) => err.code === 'relay-player-limit')
        await createRelayLogin(600, 'fair', keyFile)
        players = []
        later(24 * 60)
        await createRelayLogin(600, 'heavy', keyFile)
        assert.ok(usageAsked.at(-1).includes('customIdentifier'))
    },
    async 'at the limit, every login that still works is revoked'() {
        for (const name of ['old', 'a/b', 'stuck']) {
            respond = answerWith({ iceServers: [{ ...LOGIN, username: name }] })
            await createRelayLogin(name === 'old' ? 60 : 3600, 'me', keyFile)
        }
        later(2)
        usage = [60 * MB, 39 * MB]
        await tick()
        assert.deepStrictEqual(revoked, [])
        later(2)
        usage = [61 * MB, 39 * MB]
        refuseRevoke = 'stuck'
        await tick()
        assert.deepStrictEqual(revoked, ['a%2Fb'])
        refuseRevoke = undefined
        later(2)
        await tick()
        assert.deepStrictEqual(revoked, ['a%2Fb', 'stuck'])
    },
}

let refuseRevoke
const later = (minutes) => { clock += minutes * MINUTE }
const setLimit = (monthlyLimitGB) => writeKey(JSON.stringify({ ...KEY, monthlyLimitGB }))

function reportUsage(query) {
    usageAsked.push(query)
    if (!usage) throw new Error('offline')
    if (typeof usage === 'function') return new Response(JSON.stringify(usage()))
    const sum = { egressBytes: usage[0], ingressBytes: usage[1] }
    const accounts = [{ month: [{ sum }], players }]
    return new Response(JSON.stringify({ data: { viewer: { accounts } }, errors: null }))
}

function revoke(username) {
    if (username === refuseRevoke) return new Response(null, { status: 500 })
    revoked.push(username)
    return new Response(null, { status: 204 })
}

async function main() {
    Date.now = () => clock
    // The check runs every minute. Tests run it by hand.
    global.setInterval = (check) => {
        tick = async () => {
            check()
            await new Promise((resolve) => setTimeout(resolve, 20))
        }
        return { unref() { return this } }
    }
    global.clearInterval = () => {}
    const load = Module._load
    Module._load = function (name, ...rest) {
        return name === 'firebase-admin/auth' || name === 'firebase-admin/firestore'
            ? { getAuth: () => ({}), getFirestore: () => ({}) }
            : load.call(this, name, ...rest)
    }
    global.fetch = async (url, options) => {
        if (url.endsWith('/graphql')) return reportUsage(JSON.parse(options.body).query)
        if (url.endsWith('/revoke')) return revoke(url.split('/').at(-2))
        request = { url, options }
        return respond()
    }
    console.warn = (text) => warnings.push(text)
    let failed = 0
    for (const [name, test] of Object.entries(tests)) {
        request = undefined
        respond = answerWith(ANSWER)
        usage = [0, 0]
        players = []
        usageAsked = []
        revoked = []
        clock = (clock ?? Date.parse('2026-06-10T12:00:00Z')) + 2 * 60 * MINUTE
        // Drops the logins of the test before, which have all run out by now.
        await tick?.()
        writeKey(JSON.stringify(KEY))
        try {
            await test()
            console.log(`PASS ${name}`)
        } catch (error) {
            failed++
            console.error(`FAIL ${name}`, error)
        }
    }
    rmSync(folder, { recursive: true })
    console.log(`${Object.keys(tests).length - failed}/${Object.keys(tests).length} passed`)
    process.exit(failed ? 1 : 0)
}

main()
