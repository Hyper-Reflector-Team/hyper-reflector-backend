class Transform {
    constructor(apply) {
        this.apply = apply
    }
}

let clock = 1_000
const FieldValue = {
    serverTimestamp: () => new Transform(() => ++clock),
    increment: (by) => new Transform((current) => (typeof current === 'number' ? current : 0) + by),
    arrayUnion: (...items) => new Transform((current = []) => [...current, ...items.filter((item) => !current.includes(item))]),
}

const DELETED = Symbol('deleted')

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Transform)

function merge(current, value) {
    if (value === undefined) throw new Error('Cannot use "undefined" as a Firestore value')
    if (value instanceof Transform) return value.apply(current)
    if (Array.isArray(value)) return value.map((item) => merge(undefined, item))
    if (!isMap(value)) return value
    const result = isMap(current) ? { ...current } : {}
    for (const [key, item] of Object.entries(value)) result[key] = merge(result[key], item)
    return result
}

function createFirestore() {
    const docs = new Map()
    let queue = Promise.resolve()
    let nextId = 0
    const db = { docs, failNextCommit: false, reads: 0, seed: (path, data) => docs.set(path, data), read: (path) => docs.get(path) }

    const snapshot = (path) => ({
        id: path.split('/').pop(),
        exists: docs.has(path),
        data: () => structuredClone(docs.get(path)),
        ref: docRef(path),
    })
    const docRef = (path) => ({
        path,
        get: () => snapshot(path),
        id: path.split('/').pop(),
        set: async (data) => docs.set(path, merge(undefined, data)),
        update: async (data) => docs.set(path, merge(docs.get(path), data)),
        delete: async () => docs.delete(path),
        collection: (name) => collection(`${path}/${name}`),
    })
    const collection = (path) => ({
        doc: (id = `auto-${++nextId}`) => {
            if (typeof id !== 'string' || !id || id.includes('/')) throw new Error(`invalid document id ${id}`)
            return docRef(`${path}/${id}`)
        },
        ...query(path),
    })

    // Like Firestore: sorting leaves out documents without the field, and ties are broken by document name.
    const query = (path, { filters = [], order = null, direction = 'desc', after = null, count = Infinity } = {}) => {
        const refine = (change) => query(path, { filters, order, direction, after, count, ...change })
        const inCollection = () => [...docs.keys()].filter((id) => id.startsWith(`${path}/`) && !id.slice(path.length + 1).includes('/'))
        const matches = (data) =>
            filters.every(([key, operator, value]) => {
                if (operator === 'in') return value.includes(data[key])
                if (operator === 'array-contains') return Array.isArray(data[key]) && data[key].includes(value)
                return data[key] === value
            })
        const compare = (a, b) => {
            if (a === b) return 0
            const [left, right] = [docs.get(a)[order], docs.get(b)[order]]
            return (left === right ? (a < b ? 1 : -1) : right - left) * (direction === 'asc' ? -1 : 1)
        }
        return {
            where: (...filter) => refine({ filters: [...filters, filter] }),
            orderBy: (key, way = 'desc') => refine({ order: key, direction: way }),
            select: () => refine({}),
            count: () => ({ get: async () => ({ data: () => ({ count: inCollection().length }) }) }),
            startAfter: (doc) => refine({ after: doc.ref.path }),
            limit: (limit) => refine({ count: limit }),
            get: async () => {
                let found = inCollection().filter((id) => matches(docs.get(id)))
                if (order) found = found.filter((id) => docs.get(id)[order] !== undefined).sort(compare)
                if (after) found = found.filter((id) => compare(after, id) < 0)
                found = found.slice(0, count)
                db.reads += found.length
                return { empty: !found.length, docs: found.map(snapshot) }
            },
        }
    }

    async function run(work) {
        const writes = []
        const result = await work({
            get: async (target) => {
                if (writes.length) throw new Error('Firestore transactions require all reads before all writes')
                return target.get()
            },
            set: (ref, data, options) => writes.push([ref.path, data, options?.merge]),
            update: (ref, data) => {
                if (!docs.has(ref.path)) throw new Error(`No document to update: ${ref.path}`)
                writes.push([ref.path, data, true])
            },
            delete: (ref) => writes.push([ref.path, DELETED]),
        })

        const staged = new Map()
        for (const [path, data, keep] of writes) {
            const current = staged.has(path) ? staged.get(path) : docs.get(path)
            staged.set(path, data === DELETED ? DELETED : merge(keep ? current : undefined, data))
        }
        if (db.failNextCommit) {
            db.failNextCommit = false
            throw new Error('commit failed')
        }
        for (const [path, data] of staged) data === DELETED ? docs.delete(path) : docs.set(path, data)
        return result
    }

    db.collection = collection
    db.runTransaction = (work) => {
        const next = queue.then(() => run(work))
        queue = next.catch(() => {})
        return next
    }
    return db
}

module.exports = { createFirestore, FieldValue }
