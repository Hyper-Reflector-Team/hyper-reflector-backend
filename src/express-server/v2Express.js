const express = require('express')
const rateLimit = require('express-rate-limit')
const app = express()
const port = 8080 // 8888 for local
const FIRESTORE_ALREADY_EXISTS = 6
// firebase
const { initializeApp, cert } = require('firebase-admin/app')
const serviceAccount = require('../../keys/service_account_key.json')
const serverInfo = require('../../keys/server.ts')
const { hasServerSecret, requireServerSecret } = require('../shared/server-secret')
const { InvalidRequestError, withUser, sendError } = require('./routeHelpers')

requireServerSecret(serverInfo)

// we need to initialize the app before we require the api.
initializeApp({
    credential: cert(serviceAccount),
})

const api = require('./firebaseCalls')
const { getLeaderboard } = require('./leaderboard')
const { logDeletedMessage, profileSeenBy, registerModerationRoutes, withOwner } = require('./moderation')
const { getPunishments } = require('./punishments')
const { reportMatchResult } = require('./matchResults')
const { startMockMatch, startRelayTest } = require('./mockMatches')
const { registerReplayRoutes, startReplayCleanup, withReplays } = require('./replays')
const { updateOwnProfile, validateUserName } = require('./profile')
const { notifyProfileChanged } = require('./socketNotifier')
const { rememberPlayer } = require('./playerNames')
const { allowWebsite, registerTournamentRoutes } = require('./tournamentRoutes')

// Behind the reverse proxy, read player addresses from it so the rate limit counts each player separately.
if (process.env.VNEW_TRUST_PROXY === '1') app.set('trust proxy', 'loopback')

app.use(['/tournament', '/tournaments'], allowWebsite)

app.use(express.json()) // for parsing application/json
const apiLimiter = rateLimit({
    windowMs: 1 * 60 * 1000,
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => hasServerSecret(req, serverInfo),
    message: { error: 'Too many requests, please try again later.' },
})
app.use(apiLimiter)

// SERVER
//expects a user token from firebase auth to verify
app.post('/validate-token', withUser(async (req, res) => {
    res.send('ok')
}))

//profile api
app.post('/update-user-data', withUser(async (req, res, { uid }) => {
    const { userName } = await updateOwnProfile(uid, req.body.userData)
    res.json({ ok: true })
    await rememberPlayer({ uid, userName })
    await notifyProfileChanged(uid)
}))

app.post('/update-user-ping', async (req, res) => {
    if (!hasServerSecret(req, serverInfo)) {
        return res.status(403).send('Forbidden')
    }

    try {
        await api.updateUserLocation(req.body.userData || {}, req.body.uid)
        await rememberPlayer({ uid: req.body.uid, countryCode: req.body.userData?.countryCode })
        res.status(200).send('Updated')
    } catch (err) {
        console.error('Failed to update user ping from websocket server:', err)
        res.status(500).send('Internal Server Error')
    }
})

app.post('/mini-game/rps-result', async (req, res) => {
    if (!hasServerSecret(req, serverInfo)) {
        return res.status(403).send('Forbidden')
    }

    try {
        const result = await api.recordRpsResult({
            challengerUid: req.body.challengerUid,
            opponentUid: req.body.opponentUid,
            winnerUid: req.body.winnerUid,
        })
        res.status(200).json(result)
    } catch (error) {
        console.error('Failed to record RPS result', error)
        res.status(500).json({ error: 'rps-result-failed' })
    }
})

app.post('/mini-game/side-selection', withUser(async (req, res, { uid }) => {
    const result = await api.setSidePreference(uid, req.body.opponentUid, req.body.side)
    if (!result) throw new InvalidRequestError('failed-to-set-preference')
    res.json(result)
}))

app.post('/get-user-data', withUser(async (req, res, { uid }) => {
    const data = await api.getUserData(req.body.userUID)
    if (!data) throw new InvalidRequestError('No user found', 404)
    res.json(await profileSeenBy(uid, data))
}))

app.post('/get-user-server', async (req, res) => {
    if (!hasServerSecret(req, serverInfo)) {
        console.log('no access')
        return res.status(403).send('Forbidden')
    }

    try {
        const data = await api.getUserData(req.body.userUID)
        if (!data) return res.status(404).json({ error: 'No user found' })
        res.json({ ...data, ...(await getPunishments(data.uid)) })
    } catch (err) {
        sendError(req, res, err)
    }
})

// Called with the server secret, never by the app.
app.post('/log-deleted-message', async (req, res) => {
    if (!hasServerSecret(req, serverInfo)) return res.status(403).send('Forbidden')
    try {
        await logDeletedMessage(req.body)
        res.json({ ok: true })
    } catch (err) {
        sendError(req, res, err)
    }
})

// account setting
app.post('/create-account', withUser(async (req, res, { uid, email }) => {
    if (!email) throw new InvalidRequestError('email-required')
    const name = validateUserName(req.body.name)
    try {
        await api.createAccount({ name, email }, uid)
    } catch (err) {
        throw err.code === FIRESTORE_ALREADY_EXISTS ? new InvalidRequestError('account-exists', 409) : err
    }
    await rememberPlayer({ uid, userName: name })
    res.json({ created: true })
}))

app.post('/get-user-auth', withUser(async (req, res, { uid }) => {
    res.json(await api.getUserAccountByAuth(uid))
}))

app.post('/get-custom-token', withUser(async (req, res, { uid }) => {
    res.json(await api.getCustomToken(uid))
}))

// match related
app.post('/upload-match', withUser(async (req, res, { uid }) => {
    res.json({ status: await reportMatchResult(req.body, uid) })
}))

app.post('/start-mock-match', withUser(async (req, res, { uid }) => {
    res.json(await startMockMatch(req.body, uid))
}))

app.post('/start-relay-test', withUser(async (req, res, { uid }) => {
    res.json(await startRelayTest(uid))
}))

app.post('/get-user-matches', withUser(async (req, res, { uid }) => {
    const { lastMatchId, userUID, firstMatchId } = req.body // Get pagination cursor from client
    const { matches, lastVisible, totalMatches, firstVisible } = await api.getUserMatches(
        userUID,
        10,
        lastMatchId,
        firstMatchId,
        uid
    )
    if (!matches.length) throw new InvalidRequestError('No matches found', 404)
    res.json({
        matches: await withReplays(matches),
        lastVisible: lastVisible ? lastVisible.id : null,
        firstVisible: firstVisible ? firstVisible.id : null,
        totalMatches,
    })
}))

app.post('/get-global-set', withUser(async (req, res, { uid }) => {
    const globalSet = await api.getGlobalSet(req.body.userUID, req.body.matchId, uid)
    if (!globalSet) throw new InvalidRequestError('No matches found', 404)
    res.json({ globalSet })
}))

app.post('/get-global-stats', withUser(async (req, res) => {
    const globalStatSet = await api.getGlobalStats(req.body.userUID)
    if (!globalStatSet) throw new InvalidRequestError('No global stats found', 404)
    res.json({ globalStatSet })
}))

app.post('/get-player-stats', withUser(async (req, res) => {
    const playerStatSet = await api.getPlayerStats(req.body.userUID)
    if (!playerStatSet) throw new InvalidRequestError('No player stat data found', 404)
    res.json({ playerStatSet })
}))

app.post('/search-users', withUser(async (req, res) => {
    res.json(await api.searchUsers(req.body.query, req.body.limit))
}))

app.post('/get-leaderboard', withUser(async (req, res) => {
    res.json(await getLeaderboard(req.body))
}))

app.post('/get-titles', withUser(async (req, res) => {
    const titleData = await api.getAllTitles(req.body.userUID)
    if (!titleData) throw new InvalidRequestError('No matches found', 404)
    res.json({ titleData })
}))

app.post('/admin/create-title-flair', withOwner(async (req, res) => {
    const flair = await api.createTitleFlair(req.body.flair)
    if (!flair) throw new InvalidRequestError('Invalid flair payload')
    res.json({ flair })
}))

app.post('/admin/get-conditional-flairs', withOwner(async (req, res) => {
    res.json({ flairs: await api.getConditionalFlairs() })
}))

app.post('/admin/grant-conditional-flair', withOwner(async (req, res) => {
    const { targetUid, flair } = req.body
    if (!targetUid) throw new InvalidRequestError('targetUid is required')
    if (!(await api.grantConditionalFlair(targetUid, flair))) throw new InvalidRequestError('User not found or flair invalid', 404)
    res.json({ success: true })
}))

app.post('/admin/create-conditional-flair', withOwner(async (req, res) => {
    const flair = await api.createConditionalFlair(req.body.flair)
    if (!flair) throw new InvalidRequestError('Invalid flair payload')
    res.json({ flair })
}))

registerModerationRoutes(app)
registerTournamentRoutes(app)
registerReplayRoutes(app)

// init listen
app.listen(port, () => {
    startReplayCleanup()
    console.log(`v2 firebase api on port ${port}`)
})

app.use(express.urlencoded({ extended: true })) // for parsing application/x-www-form-urlencoded
