const express = require('express')
const rateLimit = require('express-rate-limit')
const app = express()
const port = 8080 // 8888 for local
const FIRESTORE_ALREADY_EXISTS = 6
// firebase
const { initializeApp, cert } = require('firebase-admin/app')
const { getAuth } = require('firebase-admin/auth')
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
const { reportMatchResult } = require('./matchResults')
const { startMockMatch } = require('./mockMatches')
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
app.post('/validate-token', (req, res) => {
    // if user cannot be verified kick them out of the request
    getAuth()
        .verifyIdToken(req.body.idToken)
        .then((decodedToken) => {
            const uid = decodedToken.uid
            res.send('ok')
        })
        .catch((err) => {
            console.log('user touched api without being logged in', err)
            res.send('no-ok')
        })
})

// handle auth, check for users in db that are logged in.
app.post('/logged-in', withUser(async (req, res, { uid }) => {
    await api.addLoggedInUser(req.body.userEmail, uid)
    res.json({ ok: true })
}))

app.post('/get-logged-in', async (req, res) => {
    try {
        const isLoggedIn = await api.fetchLoggedInUser(req.body.userEmail)
        res.json({ loggedIn: isLoggedIn === true }) // Ensure it's boolean
    } catch (error) {
        console.log('user not logged in')
        res.status(500).json({ error: 'server error' })
    }
})

app.post('/log-out', withUser(async (req, res) => {
    await api.removeLoggedInUser(req.body.userEmail)
    res.json({ ok: true })
}))

// insecure? - need to test more
app.post('/log-out-internal', withUser(async (req, res) => {
    await api.removeLoggedInUser(req.body.userEmail)
    res.status(200).send('Logged out')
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

app.post('/mini-game/side-selection', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        if (!decodedToken?.uid) return res.status(403).json({ error: 'unauthorized' })
        const result = await api.setSidePreference(decodedToken.uid, req.body.opponentUid, req.body.side)
        if (!result) {
            return res.status(400).json({ error: 'failed-to-set-preference' })
        }
        res.status(200).json(result)
    } catch (error) {
        console.error('Failed to set side preference', error)
        res.status(500).json({ error: 'side-preference-failed' })
    }
})

app.post('/get-user-data', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        if (!decodedToken) return

        const data = await api.getUserData(req.body.userUID)

        if (data) {
            const isOwnProfile = decodedToken.uid === req.body.userUID
            return res.json(isOwnProfile ? data : api.toPublicProfile(data))
        } else {
            return res.status(404).json({ error: 'No user found' })
        }
    } catch (err) {
        console.error(err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/get-user-server', async (req, res) => {
    if (!hasServerSecret(req, serverInfo)) {
        console.log('no access')
        return res.status(403).send('Forbidden')
    }

    try {
        const data = await api.getUserData(req.body.userUID)
        if (!data) return res.status(404).json({ error: 'No user found' })
        res.json(data)
    } catch (err) {
        sendError(req, res, err)
    }
})

// account setting
app.post('/create-account', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        if (!decodedToken.email) return res.status(400).json({ error: 'email-required' })
        const name = validateUserName(req.body.name)
        await api.createAccount({ name, email: decodedToken.email }, decodedToken.uid)
        await rememberPlayer({ uid: decodedToken.uid, userName: name })
        res.status(200).json({ created: true })
    } catch (err) {
        if (err instanceof InvalidRequestError) return sendError(req, res, err)
        if (err.code === FIRESTORE_ALREADY_EXISTS) {
            return res.status(409).json({ error: 'account-exists' })
        }
        console.log('user touched api without being logged in', err)
        res.status(403).json({ error: 'unauthorized' })
    }
})

app.post('/get-user-auth', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const data = await api.getUserAccountByAuth(uid)
        return res.json(data)
    } catch (err) {
        console.log('user touched api without being logged in', err)
        res.status(500).json({ err: 'server error' })
    }
})

app.post('/get-custom-token', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const data = await api.getCustomToken(uid)
        return res.json(data)
    } catch (err) {
        res.status(500).json({ err: 'server error' })
    }
})

// match related
app.post('/upload-match', withUser(async (req, res, { uid }) => {
    res.json({ status: await reportMatchResult(req.body, uid) })
}))

app.post('/start-mock-match', withUser(async (req, res, { uid }) => {
    res.json(await startMockMatch(req.body, uid))
}))

app.post('/get-user-matches', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const { lastMatchId, userUID, firstMatchId } = req.body // Get pagination cursor from client

        // Fetch matches with pagination
        const { matches, lastVisible, totalMatches, firstVisible } = await api.getUserMatches(
            userUID,
            10,
            lastMatchId,
            firstMatchId,
            uid
        )

        if (matches.length > 0) {
            return res.json({
                matches: await withReplays(matches),
                lastVisible: lastVisible ? lastVisible.id : null,
                firstVisible: firstVisible ? firstVisible.id : null,
                totalMatches,
            })
        } else {
            return res.status(404).json({ error: 'No matches found' })
        }
    } catch (err) {
        console.error(err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/get-global-set', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const { userUID, matchId } = req.body

        const globalSet = await api.getGlobalSet(userUID, matchId, uid)

        if (globalSet) {
            return res.json({
                globalSet,
            })
        } else {
            return res.status(404).json({ error: 'No matches found' })
        }
    } catch (err) {
        console.error(err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/get-global-stats', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const { userUID } = req.body

        const globalStatSet = await api.getGlobalStats(userUID)
        console.log(globalStatSet)
        if (globalStatSet) {
            return res.json({
                globalStatSet,
            })
        } else {
            return res.status(404).json({ error: 'No global stats found' })
        }
    } catch (err) {
        console.error(err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/get-player-stats', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const { userUID } = req.body

        // Fetch matches with pagination
        const playerStatSet = await api.getPlayerStats(userUID)

        if (playerStatSet) {
            return res.json({
                playerStatSet,
            })
        } else {
            return res.status(404).json({ error: 'No player stat data found' })
        }
    } catch (err) {
        console.error(err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/search-users', async (req, res) => {
    try {
        await getAuth().verifyIdToken(req.body.idToken)
        const { query, limit } = req.body
        const result = await api.searchUsers(query, limit)
        return res.json(result)
    } catch (err) {
        console.error(err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/get-leaderboard', withUser(async (req, res) => {
    res.json(await getLeaderboard(req.body))
}))

app.post('/get-titles', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const { userUID } = req.body

        // Fetch matches with pagination
        const titleData = await api.getAllTitles(userUID)

        if (titleData) {
            return res.json({
                titleData,
            })
        } else {
            return res.status(404).json({ error: 'No matches found' })
        }
    } catch (err) {
        console.error(err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/admin/create-title-flair', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const isAdmin = await api.isAdminUser(uid)
        if (!isAdmin) {
            return res.status(403).json({ error: 'Admin access required' })
        }

        const created = await api.createTitleFlair(req.body.flair)
        if (!created) {
            return res.status(400).json({ error: 'Invalid flair payload' })
        }

        return res.json({ flair: created })
    } catch (err) {
        console.error('create-title-flair failed', err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/admin/get-conditional-flairs', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const isAdmin = await api.isAdminUser(uid)
        if (!isAdmin) {
            return res.status(403).json({ error: 'Admin access required' })
        }

        const flairs = await api.getConditionalFlairs()
        return res.json({ flairs })
    } catch (err) {
        console.error('get-conditional-flairs failed', err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/admin/grant-conditional-flair', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const isAdmin = await api.isAdminUser(uid)
        if (!isAdmin) {
            return res.status(403).json({ error: 'Admin access required' })
        }

        const { targetUid, flair } = req.body
        if (!targetUid) {
            return res.status(400).json({ error: 'targetUid is required' })
        }

        const assigned = await api.grantConditionalFlair(targetUid, flair)
        if (!assigned) {
            return res.status(404).json({ error: 'User not found or flair invalid' })
        }

        return res.json({ success: true })
    } catch (err) {
        console.error('grant-conditional-flair failed', err)
        res.status(500).json({ error: 'Server error' })
    }
})

app.post('/admin/create-conditional-flair', async (req, res) => {
    try {
        const decodedToken = await getAuth().verifyIdToken(req.body.idToken)
        const uid = decodedToken.uid
        const isAdmin = await api.isAdminUser(uid)
        if (!isAdmin) {
            return res.status(403).json({ error: 'Admin access required' })
        }

        const created = await api.createConditionalFlair(req.body.flair)
        if (!created) {
            return res.status(400).json({ error: 'Invalid flair payload' })
        }

        return res.json({ flair: created })
    } catch (err) {
        console.error('create-conditional-flair failed', err)
        res.status(500).json({ error: 'Server error' })
    }
})

registerTournamentRoutes(app)
registerReplayRoutes(app)

// init listen
app.listen(port, () => {
    startReplayCleanup()
    console.log(`v2 firebase api on port ${port}`)
})

app.use(express.urlencoded({ extended: true })) // for parsing application/x-www-form-urlencoded
