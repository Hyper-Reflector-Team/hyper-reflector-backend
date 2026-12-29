// Lets local test servers accept "test:<uid>" login tokens and gives those players a profile. Never preload this on a live server.
const Module = require('module')

const TEST_TOKEN = /^test(-slow)?:(.+)$/
const load = Module._load
const testPlayers = new Set()
let patched = false

// Tests that bring their own API set TEST_KEYS_API_PORT instead.
function withTestProfiles(axios) {
    if (patched) return axios
    patched = true
    const post = axios.post.bind(axios)
    axios.post = async (url, body, options) =>
        url.endsWith('/get-user-server') && testPlayers.has(body.userUID)
            ? { data: { uid: body.userUID, userName: body.userUID, accountElo: 1200 } }
            : post(url, body, options)
    return axios
}

Module._load = function (request, ...rest) {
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
