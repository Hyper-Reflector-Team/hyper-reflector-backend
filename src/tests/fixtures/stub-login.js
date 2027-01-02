// Lets local test servers accept "test:<uid>" login tokens and gives those players a profile. Never preload this on a live server.
const { existsSync, readFileSync } = require('fs')
const Module = require('module')

process.env.VNEW_IP_LIMIT_SCALE ??= '1000'

const TEST_TOKEN = /^test(-slow)?:(.+)$/
const load = Module._load
const testPlayers = new Set()
let patched = false

// Test servers never ask Cloudflare for a login. While TEST_RELAY_DOWN_FILE exists they get none, for the reason in it.
// Players called "heavy-…" have used up their data.
let relayLogins = 0
class RelayUnavailableError extends Error {}
const stubRelay = {
    RelayUnavailableError,
    createRelayLogin: async (ttlSeconds, uid) => {
        if (process.env.TEST_NO_RELAY) throw new RelayUnavailableError('no relay')
        const downFile = process.env.TEST_RELAY_DOWN_FILE
        if (downFile && existsSync(downFile)) {
            throw Object.assign(new RelayUnavailableError('down'), { code: readFileSync(downFile, 'utf8') || undefined })
        }
        if (uid.startsWith('heavy-')) throw Object.assign(new RelayUnavailableError('limit'), { code: 'relay-player-limit' })
        return { username: `test-${++relayLogins}`, credential: 'test' }
    },
}

/** Four digits that are always the same for a player. */
const tagOf = (uid) => String(1000 + ([...uid].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 9000, 0)))

const loaded = new Set()
/** "priority-…" players have priority, "later-…" ones get it once their profile is reloaded. "staff-…" players are moderators. */
function rights(uid) {
    const isPriority = uid.startsWith('priority-') || (uid.startsWith('later-') && loaded.has(uid))
    loaded.add(uid)
    return { isPriority, ...(uid.startsWith('staff-') && { role: 'moderator' }) }
}

// Tests that bring their own API set TEST_KEYS_API_PORT instead.
function withTestProfiles(axios) {
    if (patched) return axios
    patched = true
    const post = axios.post.bind(axios)
    axios.post = async (url, body, options) =>
        url.endsWith('/get-user-server') && testPlayers.has(body.userUID)
            ? { data: { uid: body.userUID, userName: body.userUID, accountElo: 1200, tag: tagOf(body.userUID), ...rights(body.userUID) } }
            : post(url, body, options)
    return axios
}

Module._load = function (request, ...rest) {
    if (/shared[\\/]relay-login$/.test(request)) return stubRelay
    const loaded = load.call(this, request, ...rest)
    if (request === 'axios' && !process.env.TEST_KEYS_API_PORT) return withTestProfiles(loaded)
    if (request !== 'firebase-admin/auth') return loaded
    return {
        ...loaded,
        getAuth: (app) => ({
            verifyIdToken: async (token) => {
                const [, slow, uid] = TEST_TOKEN.exec(token) ?? []
                if (!uid) return loaded.getAuth(app).verifyIdToken(token)
                testPlayers.add(uid)
                if (slow) await new Promise((resolve) => setTimeout(resolve, 500))
                return { uid }
            },
        }),
    }
}
