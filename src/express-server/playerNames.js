const { getFirestore } = require('firebase-admin/firestore')

const db = getFirestore()
const MAX_QUERY_LENGTH = 32
const MAX_RESULTS = 8

let loading = null

/** Read from the database once, then kept up to date by rememberPlayer. */
function loadPlayers() {
    loading ??= db
        .collection('users')
        .select('uid', 'userName', 'countryCode', 'tag', 'userProfilePic', 'userTitle')
        .get()
        .then((snapshot) => {
            const players = new Map()
            for (const doc of snapshot.docs) addPlayer(players, doc.data())
            return players
        })
        .catch((error) => {
            loading = null
            throw error
        })
    return loading
}

/** Null removes a picture or title. Anything left out stays as it was. */
function addPlayer(players, { uid, userName, countryCode, ...changes }) {
    if (!uid) return
    const known = players.get(uid)
    const name = userName ?? known?.userName
    if (!name) return
    const { tag = known?.tag, userProfilePic = known?.userProfilePic, userTitle = known?.userTitle } = changes
    players.set(uid, {
        uid,
        userName: name,
        countryCode: countryCode ?? known?.countryCode ?? '',
        ...(tag && { tag }),
        ...(userProfilePic && { userProfilePic }),
        ...(userTitle && { userTitle }),
    })
}

async function rememberPlayer(player) {
    // A failed load is tried again by the next search, which then reads this change from the database.
    const players = await loading?.catch(() => null)
    if (players) addPlayer(players, player)
}

/** The code, picture and title of these players, by uid. */
async function getPlayerLooks(uids) {
    const players = await loadPlayers()
    return new Map(
        uids.filter((uid) => players.has(uid)).map((uid) => {
            const { tag, userProfilePic, userTitle } = players.get(uid)
            return [uid, { ...(tag && { tag }), ...(userProfilePic && { userProfilePic }), ...(userTitle && { userTitle }) }]
        })
    )
}

const simplify = (name) => name.toLowerCase().replace(/[\s_-]+/g, '')

/** How many letters must be added, removed, replaced or swapped with a neighbour to turn one word into the other. */
function editDistance(a, b) {
    let previous = []
    let current = Array.from({ length: b.length + 1 }, (_, i) => i)
    for (let i = 1; i <= a.length; i++) {
        const beforePrevious = previous
        previous = current
        current = [i]
        for (let j = 1; j <= b.length; j++) {
            const same = a[i - 1] === b[j - 1]
            current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (same ? 0 : 1))
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
                current[j] = Math.min(current[j], beforePrevious[j - 2] + 1)
            }
        }
    }
    return current[b.length]
}

/** Lower is better. Null means it does not match. */
function matchScore(query, userName) {
    const name = simplify(userName)
    if (name === query) return 0
    if (name.startsWith(query)) return 1
    if (name.includes(query)) return 2
    const allowed = query.length < 3 ? 0 : query.length < 6 ? 1 : 2
    if (!allowed) return null
    const parts = [name, ...userName.toLowerCase().split(/[\s_-]+/)]
    const starts = parts.flatMap((part) => [-1, 0, 1].map((extra) => part.slice(0, query.length + extra)))
    const distance = Math.min(...starts.map((start) => editDistance(query, start)))
    return distance <= allowed ? 2 + distance : null
}

/** "#4821" and "Name #4821" only look at the tag, since the name may have changed. Plain digits can be either. */
function tagScore(text, tag) {
    const wanted = /#(\d+)\s*$/.exec(text)?.[1] ?? /^\s*(\d{4,})\s*$/.exec(text)?.[1]
    if (!wanted || !tag?.startsWith(wanted)) return null
    return tag === wanted ? -1 : 0
}

async function searchPlayers(text, limit = MAX_RESULTS) {
    const typed = typeof text === 'string' ? text.slice(0, MAX_QUERY_LENGTH) : ''
    const query = simplify(typed)
    if (!query) return []
    const found = []
    for (const player of (await loadPlayers()).values()) {
        const score = tagScore(typed, player.tag) ?? (typed.includes('#') ? null : matchScore(query, player.userName))
        if (score !== null) found.push({ player, score })
    }
    return found
        .sort((a, b) => a.score - b.score || a.player.userName.length - b.player.userName.length || a.player.userName.localeCompare(b.player.userName))
        .slice(0, limit)
        .map(({ player }) => player)
}

module.exports = { getPlayerLooks, matchScore, rememberPlayer, searchPlayers, simplify }
