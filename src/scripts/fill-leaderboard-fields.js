// Gives existing players the profile fields the leaderboard sorts by. Safe to run more than once.
//   node src/scripts/fill-leaderboard-fields.js           only counts
//   node src/scripts/fill-leaderboard-fields.js --write   makes the changes
const { getFirestore } = require('firebase-admin/firestore')

const DEFAULT_ELO = 1200
const BATCH_SIZE = 20

function missingFields(user, stats = {}) {
    const wanted = {
        accountElo: typeof user.accountElo === 'number' ? user.accountElo : DEFAULT_ELO,
        totalWins: stats.totalWins || 0,
        totalGames: stats.totalGames || 0,
    }
    return Object.fromEntries(Object.entries(wanted).filter(([field, value]) => user[field] !== value))
}

async function fillLeaderboardFields(db, { write = false } = {}) {
    const statsRef = db.collection('player-stats')
    const [users, stats] = await Promise.all([db.collection('users').get(), statsRef.get()])
    const statsByUid = new Map(stats.docs.map((doc) => [doc.id, doc.data()]))

    const counts = { players: users.docs.length, withoutUid: 0, needElo: 0, needTotals: 0, updated: 0 }
    const pending = []
    for (const doc of users.docs) {
        const user = doc.data()
        if (!user.uid) {
            counts.withoutUid++
            continue
        }
        const missing = missingFields(user, statsByUid.get(user.uid))
        if ('accountElo' in missing) counts.needElo++
        if ('totalWins' in missing || 'totalGames' in missing) counts.needTotals++
        if (Object.keys(missing).length) pending.push({ ref: doc.ref, uid: user.uid })
    }
    if (!write) return counts

    // Read again inside a transaction, so a match finishing right now is not overwritten.
    const fill = ({ ref, uid }) =>
        db.runTransaction(async (transaction) => {
            const user = await transaction.get(ref)
            const latest = await transaction.get(statsRef.doc(uid))
            if (!user.exists) return
            const missing = missingFields(user.data(), latest.exists ? latest.data() : {})
            if (!Object.keys(missing).length) return
            transaction.update(ref, missing)
            counts.updated++
        })
    for (let i = 0; i < pending.length; i += BATCH_SIZE) await Promise.all(pending.slice(i, i + BATCH_SIZE).map(fill))
    return counts
}

module.exports = { fillLeaderboardFields }

if (require.main === module) {
    const { initializeApp, cert } = require('firebase-admin/app')
    initializeApp({ credential: cert(require('../../keys/service_account_key.json')) })
    const write = process.argv.includes('--write')
    fillLeaderboardFields(getFirestore(), { write })
        .then((counts) => {
            console.log(`Players: ${counts.players}`)
            console.log(`Missing Elo: ${counts.needElo}`)
            console.log(`Missing or outdated win totals: ${counts.needTotals}`)
            if (counts.withoutUid) console.log(`Skipped, no uid: ${counts.withoutUid}`)
            console.log(write ? `Updated: ${counts.updated}` : 'Nothing changed. Run again with --write to fill these in.')
        })
        .catch((error) => {
            console.error('Failed', error)
            process.exitCode = 1
        })
}
