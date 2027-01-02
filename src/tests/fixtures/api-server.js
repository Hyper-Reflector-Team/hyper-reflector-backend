const Module = require('module')

const users = new Map([
    ['player@test', { uid: 'player', userEmail: 'player@test', userName: 'Player', accountElo: 1200 }],
    ['owner@test', { uid: 'owner', userEmail: 'owner@test', userName: 'Boss' }],
    ['old-admin@test', { uid: 'old-admin', userEmail: 'old-admin@test', userName: 'Former', role: 'admin' }],
])

function requireString(value) {
    if (typeof value !== 'string' || !value) throw new Error('Error: value is not a valid document path')
}

function docRef(rows, id) {
    requireString(id)
    return {
        get: async () => ({ exists: rows.has(id), data: () => rows.get(id) }),
        set: async (value, options) => rows.set(id, options?.merge ? { ...rows.get(id), ...value } : value),
        update: async (value) => rows.set(id, { ...rows.get(id), ...value }),
        delete: async () => rows.delete(id),
    }
}

function query(rows, matches = () => true) {
    return {
        doc: (id) => docRef(rows, id),
        where: (key, _operator, value) => {
            if (typeof value !== 'boolean') requireString(value)
            return query(rows, (row) => matches(row) && row[key] === value)
        },
        limit: () => query(rows, matches),
        get: async () => {
            const found = [...rows].filter(([, row]) => matches(row))
            const docs = found.map(([id, row]) => ({ id, data: () => row, ref: docRef(rows, id) }))
            return { empty: docs.length === 0, docs }
        },
    }
}

const stubs = {
    'firebase-admin/app': { initializeApp() {}, cert() {} },
    'firebase-admin/auth': {
        getAuth: () => ({
            verifyIdToken: async (token) => {
                if (!['player', 'owner', 'old-admin'].includes(token)) throw new Error('invalid token')
                return { uid: token, email: `${token}@test` }
            },
        }),
    },
    'firebase-admin/firestore': {
        getFirestore: () => ({ collection: (name) => query(name === 'users' ? users : new Map()) }),
        FieldValue: { arrayUnion: (...values) => values },
    },
}

const load = Module._load
Module._load = function (request, ...rest) {
    if (stubs[request]) return stubs[request]
    return load.call(this, request, ...rest)
}

const { Server } = require('net')
const listen = Server.prototype.listen
Server.prototype.listen = function (_port, ...rest) {
    this.once('listening', () => console.log('listening on port'))
    return listen.call(this, Number(process.env.TEST_API_PORT), ...rest)
}

require('../../express-server/v2Express.js')
