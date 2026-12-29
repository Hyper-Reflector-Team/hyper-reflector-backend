const { getFirestore } = require('firebase-admin/firestore')
const { sanitizeUserRecord, toPublicProfile } = require('./firebaseCalls')
const { InvalidRequestError } = require('./routeHelpers')

const SORT_FIELDS = { elo: 'accountElo', wins: 'totalWins' }
const DEFAULT_PAGE_SIZE = 25
const MAX_PAGE_SIZE = 50

const usersRef = getFirestore().collection('users')

function readOptions({ sortBy = 'elo', limit, cursor, country }) {
    if (!Object.hasOwn(SORT_FIELDS, sortBy)) throw new InvalidRequestError('unknown leaderboard')
    if (cursor != null && (typeof cursor !== 'string' || !cursor)) throw new InvalidRequestError('invalid cursor')
    if (country != null && !/^[a-z]{2}$/i.test(country)) throw new InvalidRequestError('invalid country')
    const pageSize = Math.min(Math.max(Math.trunc(Number(limit)) || DEFAULT_PAGE_SIZE, 1), MAX_PAGE_SIZE)
    return { sortBy, pageSize, cursor: cursor ?? null, country: country ?? null }
}

/**
 * One page of players, best first. Players without the sort field are left out: see src/scripts/fill-leaderboard-fields.js.
 * The cursor is a uid because the documents are named after email addresses, which must never be sent out.
 */
async function getLeaderboard(options) {
    const { sortBy, pageSize, cursor, country } = readOptions(options)

    let query = usersRef
    if (country) query = query.where('countryCode', 'in', [country.toUpperCase(), country.toLowerCase()])
    query = query.orderBy(SORT_FIELDS[sortBy], 'desc')
    if (cursor) {
        const last = await usersRef.where('uid', '==', cursor).limit(1).get()
        if (last.empty) throw new InvalidRequestError('invalid cursor')
        query = query.startAfter(last.docs[0])
    }

    // One extra tells us whether there is another page.
    const found = (await query.limit(pageSize + 1).get()).docs
    const players = found.slice(0, pageSize).map((doc) => doc.data()).filter((player) => player.uid)
    const entries = players.map((player) => ({
        user: toPublicProfile(sanitizeUserRecord(player)),
        stats:
            sortBy === 'wins'
                ? { totalWins: player.totalWins, totalGames: player.totalGames ?? 0 }
                : { accountElo: player.accountElo },
    }))
    return { entries, nextCursor: found.length > pageSize ? (players.at(-1)?.uid ?? null) : null }
}

module.exports = { getLeaderboard }
