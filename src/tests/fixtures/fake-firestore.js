class Transform {
    constructor(apply) {
        this.apply = apply
    }
}

const FieldValue = {
    increment: (by) => new Transform((current) => (typeof current === 'number' ? current : 0) + by),
    arrayUnion: (...items) => new Transform((current = []) => [...current, ...items.filter((item) => !current.includes(item))]),
}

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
    const db = { docs, failNextCommit: false, seed: (path, data) => docs.set(path, data), read: (path) => docs.get(path) }

    const snapshot = (path) => ({
        exists: docs.has(path),
        data: () => structuredClone(docs.get(path)),
        ref: docRef(path),
    })
    const docRef = (path) => ({
        path,
        get: () => snapshot(path),
        update: async (data) => docs.set(path, merge(docs.get(path), data)),
        collection: (name) => collection(`${path}/${name}`),
    })
    const collection = (path) => ({
        doc: (id) => {
            if (typeof id !== 'string' || !id || id.includes('/')) throw new Error(`invalid document id ${id}`)
            return docRef(`${path}/${id}`)
        },
        where: (key, _operator, value) => ({
            limit: (count) => ({
                get: () => {
                    const found = [...docs.keys()].filter((id) => id.startsWith(`${path}/`) && docs.get(id)[key] === value)
                    return { empty: !found.length, docs: found.slice(0, count).map(snapshot) }
                },
            }),
        }),
    })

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
        })

        const staged = new Map()
        for (const [path, data, keep] of writes) {
            const current = staged.has(path) ? staged.get(path) : docs.get(path)
            staged.set(path, merge(keep ? current : undefined, data))
        }
        if (db.failNextCommit) {
            db.failNextCommit = false
            throw new Error('commit failed')
        }
        for (const [path, data] of staged) docs.set(path, data)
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
