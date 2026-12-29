const { getAuth } = require('firebase-admin/auth')
const { getFirestore, FieldValue } = require('firebase-admin/firestore')

// firebase related commands
const db = getFirestore()

const usersRef = db.collection('users')
const logInUserRef = db.collection('logged-in')
const DEFAULT_RPS_ELO = 1200

function sanitizeUserRecord(data) {
    if (!data) return null
const allowedFields = [
        'uid',
        'userName',
        'userProfilePic',
        'userTitle',
        'accountElo',
        'countryCode',
        'knownAliases',
        'winStreak',
        'longestWinStreak',
        'lastKnownPings',
        'pingLat',
        'pingLon',
        'gravEmail',
        'role',
        'assignedFlairs',
        'rpsElo',
        'sidePreferences',
        'createdAt',
    ]
    const sanitized = {}
    allowedFields.forEach((field) => {
        if (data[field] !== undefined) {
            sanitized[field] = data[field]
        }
    })
    if (sanitized.winStreak === undefined && typeof data.winstreak === 'number') {
        sanitized.winStreak = data.winstreak
    }
    delete sanitized.winstreak
    sanitized.sidePreferences = sanitizeSidePreferencesMap(data.sidePreferences)
    return sanitized
}

function sanitizeSidePreferencesMap(input) {
    if (!input || typeof input !== 'object') return {}
    const now = Date.now()
    return Object.entries(input).reduce((acc, [key, value]) => {
        if (!value || typeof value !== 'object') return acc
        const side = value.side === 'player2' ? 'player2' : value.side === 'player1' ? 'player1' : null
        const expiresAt = typeof value.expiresAt === 'number' ? value.expiresAt : 0
        if (!side || expiresAt <= now) return acc
        const ownerUid =
            typeof value.ownerUid === 'string' && value.ownerUid.length ? value.ownerUid : ''
        const opponentUid =
            typeof value.opponentUid === 'string' && value.opponentUid.length ? value.opponentUid : key
        if (!ownerUid || !opponentUid) return acc
        acc[key] = { side, ownerUid, opponentUid, expiresAt }
        return acc
    }, {})
}

async function getUserDocByUid(uid) {
    if (!uid) return null
    const snapshot = await usersRef.where('uid', '==', uid).limit(1).get()
    if (snapshot.empty) return null
    return snapshot.docs[0]
}

function resolveRpsElo(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : DEFAULT_RPS_ELO
}

function calculateEloRating(current, opponent, score, k = 32) {
    const expected = 1 / (1 + Math.pow(10, (opponent - current) / 400))
    const nextRating = current + k * (score - expected)
    return Math.max(0, Math.round(nextRating))
}

async function recordRpsResult({ challengerUid, opponentUid, winnerUid }) {
    if (!challengerUid || !opponentUid) {
        return { ratings: {} }
    }
    const [challengerDoc, opponentDoc] = await Promise.all([
        getUserDocByUid(challengerUid),
        getUserDocByUid(opponentUid),
    ])
    if (!challengerDoc || !opponentDoc) {
        return { ratings: {} }
    }
    const challengerData = challengerDoc.data() || {}
    const opponentData = opponentDoc.data() || {}
    const challengerElo = resolveRpsElo(challengerData.rpsElo)
    const opponentElo = resolveRpsElo(opponentData.rpsElo)
    const challengerScore =
        winnerUid === challengerUid ? 1 : winnerUid === opponentUid ? 0 : 0.5
    const opponentScore = 1 - challengerScore
    const nextChallenger = calculateEloRating(challengerElo, opponentElo, challengerScore)
    const nextOpponent = calculateEloRating(opponentElo, challengerElo, opponentScore)

    await Promise.all([
        challengerDoc.ref.set({ rpsElo: nextChallenger }, { merge: true }),
        opponentDoc.ref.set({ rpsElo: nextOpponent }, { merge: true }),
    ])

    return {
        ratings: {
            [challengerUid]: nextChallenger,
            [opponentUid]: nextOpponent,
        },
    }
}

async function setSidePreference(ownerUid, opponentUid, side) {
    if (!ownerUid || !opponentUid) return null
    if (ownerUid === opponentUid) return null
    const normalizedSide = side === 'player2' ? 'player2' : side === 'player1' ? 'player1' : null
    if (!normalizedSide) return null

    const [ownerDoc, opponentDoc] = await Promise.all([
        getUserDocByUid(ownerUid),
        getUserDocByUid(opponentUid),
    ])
    if (!ownerDoc || !opponentDoc) return null

    const expiresAt = Date.now() + 60 * 60 * 1000
    const ownerPrefs = sanitizeSidePreferencesMap(ownerDoc.data()?.sidePreferences || {})
    const opponentPrefs = sanitizeSidePreferencesMap(opponentDoc.data()?.sidePreferences || {})

    ownerPrefs[opponentUid] = {
        side: normalizedSide,
        ownerUid,
        opponentUid,
        expiresAt,
    }
    opponentPrefs[ownerUid] = {
        side: normalizedSide === 'player1' ? 'player2' : 'player1',
        ownerUid,
        opponentUid: ownerUid,
        expiresAt,
    }

    await Promise.all([
        ownerDoc.ref.set({ sidePreferences: ownerPrefs }, { merge: true }),
        opponentDoc.ref.set({ sidePreferences: opponentPrefs }, { merge: true }),
    ])

    return {
        ownerEntry: ownerPrefs[opponentUid],
        opponentEntry: opponentPrefs[ownerUid],
    }
}

async function addLoggedInUser(userEmail, token) {
    if (userEmail && token) {
        await logInUserRef.doc(userEmail).set({
            token,
        })
    }
}

async function fetchLoggedInUser(userEmail) {
    if (userEmail && userEmail.length) {
        const doc = await logInUserRef.doc(userEmail).get()
        if (doc.exists) {
            return true
        }
        return false
    }
    return 'something something'
}

async function removeLoggedInUser(userEmail) {
    if (!userEmail?.length) return
    const data = await logInUserRef.doc(userEmail).delete()
    if (data) {
        console.log(data)
    }
}

async function createAccount({ name, email }, token) {
    if (!token) return
    const querySnapshot = await usersRef.where('uid', '==', token).get()
    if (querySnapshot.empty) {
        await usersRef.doc(email).create({
            userEmail: email,
            userName: name,
            userNameLower: name.toLowerCase(),
            userProfilePic: null,
            uid: token,
            accountElo: 1200,
            createdAt: Date.now(),
        })
        await db.collection('player-stats').doc(token).set({
            totalWins: 0,
            totalLosses: 0,
            totalGames: 0,
            accountElo: 1200,
            winStreak: 0,
            longestWinStreak: 0,
        })
    } else {
        return null
    }
}

/** Location details worked out by the websocket server, never sent by players. */
async function updateUserLocation(data, uid) {
    const updates = {}
    for (const field of ['countryCode', 'lastKnownPings', 'pingLat', 'pingLon']) {
        if (data[field] !== undefined) updates[field] = data[field]
    }
    const userDoc = await getUserDocByUid(uid)
    if (userDoc && Object.keys(updates).length) await userDoc.ref.update(updates)
}

async function getUserData(uid) {
    if (!uid) return
    const querySnapshot = await usersRef.where('uid', '==', uid).get()
    if (!querySnapshot.empty) {
        const doc = querySnapshot.docs[0]
        const { userEmail, ...filteredData } = doc.data() // exclude email
        return sanitizeUserRecord(filteredData)
    } else {
        return null
    }
}

function toPublicProfile(profile) {
    if (!profile) return null
    const { pingLat, pingLon, gravEmail, ...publicProfile } = profile
    return publicProfile
}

async function getUserAccountByAuth(token) {
    if (!token) return
    const querySnapshot = await usersRef.where('uid', '==', token).get()
    if (!querySnapshot.empty) {
        const doc = querySnapshot.docs[0]
        const { userEmail, ...filteredData } = doc.data() // exclude email
        return sanitizeUserRecord(filteredData)
    } else {
        return null
    }
}

// get custom token for auto log in
async function getCustomToken(idToken) {
    if (!idToken) return
    const customToken = await getAuth().createCustomToken(idToken)
    return customToken
}

// match related functions
async function getGlobalSet(uid, matchId) {
    if (!uid) return null
    const setCollectionRef = db.collection('global-matches').doc(matchId)
    const data = await setCollectionRef.get()
    if (!data.empty) {
        if (!data.data()) return null
        return data.data()
    } else {
        return null
    }
}

async function getGlobalStats(uid) {
    if (!uid) return null

    const statDocRef = db.collection('global-stats').doc('global-match-stats')
    const docSnap = await statDocRef.get()
    console.log(docSnap)
    if (!docSnap.exists) {
        return null
    }

    const data = docSnap.data()
    console.log(data)
    if (!data) {
        return null
    }

    return data
}
async function getPlayerStats(uid) {
    if (!uid) return null
    const statCollection = db.collection('player-stats').doc(uid)
    const data = await statCollection.get()
    if (!data.empty) {
        if (!data.data()) return null
        return data.data()
    } else {
        return null
    }
}

async function getAllTitles(uid) {
    if (!uid) return null
    const titleCollectionRef = db.collection('titles').doc('data')
    const data = await titleCollectionRef.get()
    if (!data.empty) {
        if (!data.data()) return null
        console.log(data.data())
        return data.data()
    } else {
        return null
    }
}

function normalizeFlair(flair) {
    if (!flair || typeof flair !== 'object') return null
    const title =
        typeof flair.title === 'string' && flair.title.trim().length
            ? flair.title.trim()
            : null
    if (!title) {
        return null
    }
    return {
        title,
        bgColor:
            typeof flair.bgColor === 'string' && flair.bgColor.trim().length
                ? flair.bgColor
                : '#1f1f24',
        color:
            typeof flair.color === 'string' && flair.color.trim().length
                ? flair.color
                : '#f2f2f7',
        border:
            typeof flair.border === 'string' && flair.border.trim().length
                ? flair.border
                : '#37373f',
    }
}

async function createTitleFlair(flair) {
    const normalized = normalizeFlair(flair)
    if (!normalized) return null
    const titleCollectionRef = db.collection('titles').doc('data')
    const doc = await titleCollectionRef.get()
    const existing = Array.isArray(doc.data()?.titles) ? doc.data().titles : []
    const alreadyExists = existing.some((entry) => entry.title === normalized.title)
    if (alreadyExists) {
        return normalized
    }
    const updated = [...existing, normalized]
    await titleCollectionRef.set({ titles: updated }, { merge: true })
    return normalized
}

async function assignTitleFlair(targetUid, flair) {
    if (!targetUid) return false
    const normalized = normalizeFlair(flair)
    if (!normalized) return false
    const snapshot = await usersRef.where('uid', '==', targetUid).limit(1).get()
    if (snapshot.empty) return false
    await snapshot.docs[0].ref.update({
        userTitle: normalized,
        assignedFlairs: FieldValue.arrayUnion(normalized),
    })
    return true
}

async function addAssignedFlair(targetUid, flair) {
    if (!targetUid) return false
    const normalized = normalizeFlair(flair)
    if (!normalized) return false
    const snapshot = await usersRef.where('uid', '==', targetUid).limit(1).get()
    if (snapshot.empty) return false
    await snapshot.docs[0].ref.update({
        assignedFlairs: FieldValue.arrayUnion(normalized),
    })
    return true
}

const conditionalCollectionRef = db.collection('conditional-flairs').doc('data')

async function createConditionalFlair(flair) {
    const normalized = normalizeFlair(flair)
    if (!normalized) return null
    const doc = await conditionalCollectionRef.get()
    const existing = Array.isArray(doc.data()?.flairs) ? doc.data().flairs : []
    const alreadyExists = existing.some((entry) => entry.title === normalized.title)
    if (alreadyExists) {
        return normalized
    }
    const updated = [...existing, normalized]
    await conditionalCollectionRef.set({ flairs: updated }, { merge: true })
    return normalized
}

async function getConditionalFlairs() {
    const doc = await conditionalCollectionRef.get()
    if (!doc.exists) return []
    const data = doc.data()
    if (!data) return []
    return Array.isArray(data.flairs) ? data.flairs : []
}

async function grantConditionalFlair(targetUid, flair) {
    return addAssignedFlair(targetUid, flair)
}

async function isAdminUser(uid) {
    if (!uid) return false
    const snapshot = await usersRef.where('uid', '==', uid).limit(1).get()
    if (snapshot.empty) return false
    const data = snapshot.docs[0].data()
    return typeof data.role === 'string' && data.role.toLowerCase() === 'admin'
}

async function searchUsers(query = '', limit = 25, cursorName = null) {
    const normalizedQuery = (query || '').trim().toLowerCase()
    const pageSize = Math.min(Number(limit) || 25, 50)
    let ref = usersRef.orderBy('userNameLower')
    if (normalizedQuery) {
        const end = `${normalizedQuery}\uf8ff`
        ref = ref.where('userNameLower', '>=', normalizedQuery).where('userNameLower', '<=', end)
    }
    if (cursorName) {
        ref = ref.startAfter(cursorName.toLowerCase())
    }
    const snapshot = await ref.limit(pageSize).get()
    if (snapshot.empty) {
        return { users: [], nextCursor: null }
    }
    const users = snapshot.docs.map((doc) => toPublicProfile(sanitizeUserRecord(doc.data()))).filter(Boolean)
    const lastDoc = snapshot.docs[snapshot.docs.length - 1]
    return {
        users,
        nextCursor: lastDoc ? lastDoc.get('userNameLower') : null,
    }
}

async function getLeaderboard(sortBy = 'elo', limit = 25, cursorValue = null) {
    const pageSize = Math.min(Number(limit) || 25, 50)
    const offset = cursorValue !== null && cursorValue !== undefined ? Number(cursorValue) : 0

    if (sortBy === 'wins') {
        const [statsSnapshot, usersSnapshot] = await Promise.all([
            db.collection('player-stats').get(),
            usersRef.get(),
        ])

        const statsMap = new Map()
        for (const doc of statsSnapshot.docs) {
            statsMap.set(doc.id, doc.data())
        }

        const allEntries = []
        for (const doc of usersSnapshot.docs) {
            const user = toPublicProfile(sanitizeUserRecord(doc.data()))
            if (!user) continue
            const stats = statsMap.get(user.uid) || {}
            allEntries.push({
                user,
                stats: {
                    totalWins: stats.totalWins || 0,
                    totalLosses: stats.totalLosses || 0,
                    totalGames: stats.totalGames || 0,
                },
                _sort: stats.totalWins || 0,
            })
        }

        allEntries.sort((a, b) => b._sort - a._sort)
        const page = allEntries.slice(offset, offset + pageSize)
        return {
            entries: page.map(({ user, stats }) => ({ user, stats })),
            nextCursor: offset + pageSize < allEntries.length ? offset + pageSize : null,
        }
    }

    const usersSnapshot = await usersRef.get()
    const allEntries = []
    for (const doc of usersSnapshot.docs) {
        const user = toPublicProfile(sanitizeUserRecord(doc.data()))
        if (!user) continue
        allEntries.push({
            user,
            stats: { accountElo: doc.get('accountElo') ?? 1200 },
            _sort: doc.get('accountElo') ?? 1200,
        })
    }

    allEntries.sort((a, b) => b._sort - a._sort)
    const page = allEntries.slice(offset, offset + pageSize)
    return {
        entries: page.map(({ user, stats }) => ({ user, stats })),
        nextCursor: offset + pageSize < allEntries.length ? offset + pageSize : null,
    }
}


async function getUserMatches(uid, limit = 10, lastMatchId = null, firstMatchId = null) {
    if (!uid) return null

    const matchCollectionRef = db.collection('recent-matches').doc(uid).collection('sessions')
    const totalMatchesSnapshot = await matchCollectionRef.count().get()
    const totalMatches = totalMatchesSnapshot.data().count

    let query = matchCollectionRef.orderBy('timestamp', 'desc').limit(limit)

    if (lastMatchId) {
        console.log('getting match data from last id', lastMatchId)
        const lastDoc = await matchCollectionRef.doc(lastMatchId).get()
        if (lastDoc.exists) {
            query = query.startAfter(lastDoc)
        }
    }
    if (firstMatchId) {
        console.log('getting match data from first id', firstMatchId)
        const firstDoc = await matchCollectionRef.doc(firstMatchId).get()
        if (firstDoc.exists) {
            query = matchCollectionRef
                .orderBy('timestamp', 'desc')
                .endBefore(firstDoc)
                .limitToLast(limit) // Ensure correct ordering when going backward
        }
    }

    const querySnapshot = await query.get()
    const matches = querySnapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }))

    return {
        matches,
        lastVisible: querySnapshot.docs[querySnapshot.docs.length - 1] || null,
        firstVisible: querySnapshot.docs[0] || null,
        totalMatches,
    }
}

module.exports = {
    getUserMatches,
    getGlobalSet,
    getGlobalStats,
    getPlayerStats,
    getCustomToken,
    getUserAccountByAuth,
    getUserData,
    toPublicProfile,
    getAllTitles,
    updateUserLocation,
    createAccount,
    removeLoggedInUser,
    fetchLoggedInUser,
    addLoggedInUser,
    searchUsers,
    getLeaderboard,
    createTitleFlair,
    assignTitleFlair,
    isAdminUser,
    createConditionalFlair,
    getConditionalFlairs,
    grantConditionalFlair,
    addAssignedFlair,
    recordRpsResult,
    setSidePreference,
}
