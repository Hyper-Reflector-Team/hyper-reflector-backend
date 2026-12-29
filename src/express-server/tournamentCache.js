const MAX_AGE_MS = 5 * 60 * 1000
const MAX_ENTRIES = 200

/** Remembers what a load returned, so many people can watch a tournament without reading the database each time. */
function createCache() {
    const entries = new Map()
    return {
        get(key, load) {
            const entry = entries.get(key)
            if (entry && Date.now() - entry.at < MAX_AGE_MS) return entry.value
            entries.delete(key)
            if (entries.size >= MAX_ENTRIES) entries.delete(entries.keys().next().value)
            const value = load()
            entries.set(key, { value, at: Date.now() })
            value.catch(() => {
                if (entries.get(key)?.value === value) entries.delete(key)
            })
            return value
        },
        delete: (key) => entries.delete(key),
        clear: () => entries.clear(),
    }
}

module.exports = { createCache }
