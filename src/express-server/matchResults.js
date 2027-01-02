const { getFirestore, FieldValue } = require('firebase-admin/firestore')
const { getCharacterByCode, parseMatchData } = require('./data')
const { rememberReplay, writeReplay } = require('./replays')
const { notifyProfileChanged, notifyRatingsChanged } = require('./socketNotifier')
const { MOCK_PLAYER } = require('../shared/mock-players')
const { InvalidRequestError } = require('./routeHelpers')
const { calculateNewElo } = require('./utils')
const { requireMatchSecret, verifyMatchTicket } = require('../shared/match-ticket')
const serverInfo = require('../../keys/server.ts')

const db = getFirestore()
const MATCH_SECRET = requireMatchSecret(serverInfo)

const DEFAULT_ELO = 1200
// A session can outlast its ticket, which only has to be fresh when the match connects.
const TICKET_GRACE_MS = 8 * 60 * 60 * 1000
// Every game of a session shares one Firestore document, which is limited to 1 MiB.
const MAX_GAMES = 99
const MAX_RAW_LENGTH = 8 * 1024

function readCode(parsed, key) {
    const value = parsed[key]
    if (!Number.isInteger(value) || value < 0 || value > 255) throw new InvalidRequestError(`invalid ${key}`)
    return value
}

function readReport(body, uid) {
    const claims = verifyMatchTicket(body.ticket, MATCH_SECRET, Date.now() - TICKET_GRACE_MS)
    if (!claims || claims.uid !== uid) throw new InvalidRequestError('invalid match ticket')

    const { game } = body
    if (!Number.isInteger(game) || game < 1 || game > MAX_GAMES) throw new InvalidRequestError('invalid game number')

    const raw = body.matchData?.raw
    if (typeof raw !== 'string' || raw.length > MAX_RAW_LENGTH) throw new InvalidRequestError('invalid match data')

    const parsed = parseMatchData(raw)
    const p1Won = parsed['p1-win'] === true
    if (p1Won === (parsed['p2-win'] === true)) throw new InvalidRequestError('match data has no clear winner')

    return {
        matchId: claims.matchId,
        replayId: claims.replayId ?? null,
        mock: claims.mock === true,
        game,
        uid,
        players: claims.slot === 0 ? [claims.uid, claims.peerUid] : [claims.peerUid, claims.uid],
        winnerSlot: p1Won ? 0 : 1,
        chars: ['player1-char', 'player2-char'].map((key) => getCharacterByCode(readCode(parsed, key))),
        supers: ['player1-super', 'player2-super'].map((key) => readCode(parsed, key)),
        raw,
    }
}

function resolveStatus(report, existing) {
    const claimsLoss = report.players[report.winnerSlot] !== report.uid
    if (!existing) return claimsLoss ? 'confirmed' : 'pending'
    if (existing.reports[report.uid] !== undefined) return 'duplicate'

    const agrees = Object.values(existing.reports).every((slot) => slot === report.winnerSlot)
    if (!agrees) return 'conflict'
    return 'confirmed'
}

function buildSession(existing, report, names, confirmed) {
    const entry = {
        game: report.game,
        matchData: { raw: report.raw },
        timestamp: Date.now(),
        player1Char: report.chars[0],
        player2Char: report.chars[1],
        result: String(report.winnerSlot + 1),
        player1Super: report.supers[0],
        player2Super: report.supers[1],
        unconfirmed: !confirmed,
    }
    const matches = [...(existing?.matches ?? []).filter((match) => match.game !== report.game), entry]
    matches.sort((a, b) => a.game - b.game)
    const countWins = (result) => matches.filter((match) => !match.unconfirmed && match.result === result).length

    return {
        sessionId: report.matchId,
        replayId: report.replayId ?? existing?.replayId ?? null,
        ...(report.mock && { mock: true }),
        player1: report.players[0],
        player2: report.players[1],
        player1Name: names[0],
        player2Name: names[1],
        matches,
        player1Wins: countWins('1'),
        player2Wins: countWins('2'),
        timestamp: Date.now(),
    }
}

function writeHistory(transaction, session) {
    const uniqueChars = (player) => {
        const picks = session.matches.map((match) => ({ char: match[`${player}Char`], super: match[`${player}Super`] }))
        return [...new Map(picks.map((pick) => [`${pick.char}-${pick.super}`, pick])).values()]
    }
    const summary = {
        sessionId: session.sessionId,
        replayId: session.replayId,
        ...(session.mock && { mock: true }),
        player1Name: session.player1Name,
        player2Name: session.player2Name,
        player1Uid: session.player1,
        player2Uid: session.player2,
        timestamp: session.timestamp,
        p1Wins: session.player1Wins,
        p2Wins: session.player2Wins,
        unconfirmedGames: session.matches.filter((match) => match.unconfirmed).length,
        player1Chars: uniqueChars('player1'),
        player2Chars: uniqueChars('player2'),
    }

    transaction.set(db.collection('global-matches').doc(session.sessionId), session)
    for (const uid of [session.player1, session.player2]) {
        if (uid === MOCK_PLAYER.uid) continue
        const ref = db.collection('recent-matches').doc(uid).collection('sessions').doc(session.sessionId)
        transaction.set(ref, summary)
    }
    writeReplay(transaction, summary)
    return summary
}

function characterStats(report, slot) {
    const won = report.winnerSlot === slot
    return {
        [report.chars[slot]]: {
            picks: FieldValue.increment(1),
            superChoice: {
                [report.supers[slot]]: {
                    wins: FieldValue.increment(won ? 1 : 0),
                    losses: FieldValue.increment(won ? 0 : 1),
                },
            },
        },
    }
}

function writeRatings(transaction, report, userDocs, streakDocs) {
    const elos = userDocs.map((doc) => doc.data().accountElo || DEFAULT_ELO)

    return report.players.map((uid, slot) => {
        const won = report.winnerSlot === slot
        const accountElo = calculateNewElo(elos[slot], elos[1 - slot], won)
        const streak = streakDocs[slot].exists ? streakDocs[slot].data() : {}
        const winStreak = won ? (streak.current || 0) + 1 : 0
        const longestWinStreak = Math.max(winStreak, streak.longest || 0)

        transaction.update(userDocs[slot].ref, {
            accountElo,
            winStreak,
            longestWinStreak,
            // Copies of the player-stats totals, so the leaderboard only has to read profiles.
            totalGames: FieldValue.increment(1),
            totalWins: FieldValue.increment(won ? 1 : 0),
        })
        transaction.set(
            streakDocs[slot].ref,
            { current: winStreak, longest: longestWinStreak, lastResult: won ? 'win' : 'loss', updatedAt: Date.now() },
            { merge: true }
        )
        transaction.set(
            db.collection('player-stats').doc(uid),
            {
                accountElo,
                totalGames: FieldValue.increment(1),
                totalWins: FieldValue.increment(won ? 1 : 0),
                totalLosses: FieldValue.increment(won ? 0 : 1),
                winStreak,
                longestWinStreak,
                characters: characterStats(report, slot),
                lastUpdated: Date.now(),
            },
            { merge: true }
        )
        return { uid, before: elos[slot], after: accountElo, won, opponentName: userDocs[1 - slot].data().userName ?? null }
    })
}

function writeGlobalStats(transaction, report) {
    const ref = db.collection('global-stats').doc('global-match-stats')
    transaction.set(
        ref,
        {
            globalNumberOfMatches: FieldValue.increment(1),
            globalWinCount: { [report.winnerSlot + 1]: FieldValue.increment(1) },
        },
        { merge: true }
    )
    // One write per player, so a mirror match counts both picks of the same character.
    for (const slot of [0, 1]) {
        transaction.set(ref, { globalCharacterChoice: characterStats(report, slot) }, { merge: true })
    }
}

/** What a mock game would do to the player's Elo, on top of the earlier games of the same match. */
function mockRatingChange(report, earlierMatches, accountElo) {
    const slot = report.players.indexOf(report.uid)
    const play = (elo, won) => calculateNewElo(elo, MOCK_PLAYER.accountElo, won)
    const before = earlierMatches.reduce((elo, match) => play(elo, match.result === String(slot + 1)), accountElo || DEFAULT_ELO)
    const won = report.winnerSlot === slot
    return { uid: report.uid, before, after: play(before, won), won, opponentName: MOCK_PLAYER.userName }
}

// Only the player's own history changes, and they see the Elo they would have got: a mock match must never move ratings, the leaderboard or global stats.
async function saveMockResult(report) {
    const { status, match, rating } = await db.runTransaction(async (transaction) => {
        const session = await transaction.get(db.collection('global-matches').doc(report.matchId))
        const existing = session.exists ? session.data() : null
        if (existing?.matches.some((match) => match.game === report.game)) return { status: 'duplicate' }

        const user = await transaction.get(db.collection('users').where('uid', '==', report.uid).limit(1))
        if (user.empty) throw new InvalidRequestError('the player needs an account')
        const { userName = null, accountElo } = user.docs[0].data()
        const names = report.players.map((uid) => (uid === MOCK_PLAYER.uid ? MOCK_PLAYER.userName : userName))
        const match = writeHistory(transaction, buildSession(existing, report, names, true))
        return { status: 'confirmed', match, rating: mockRatingChange(report, existing?.matches ?? [], accountElo) }
    })
    if (match) await rememberReplay(match)
    if (rating) await notifyRatingsChanged({ matchId: report.matchId, game: report.game, players: [rating] })
    return status
}

// Elo only moves once both players report the same winner, or the loser reports the loss.
async function reportMatchResult(body, uid) {
    const report = readReport(body, uid)
    if (report.mock) return saveMockResult(report)

    const resultRef = db.collection('match-results').doc(`${report.matchId}-g${report.game}`)
    const sessionRef = db.collection('global-matches').doc(report.matchId)

    const { status, ratings, match } = await db.runTransaction(async (transaction) => {
        const result = await transaction.get(resultRef)
        const existing = result.exists ? result.data() : null
        const outcome = resolveStatus(report, existing)
        if (outcome === 'duplicate') return { status: outcome }

        const session = await transaction.get(sessionRef)
        const users = await Promise.all(
            report.players.map((player) => transaction.get(db.collection('users').where('uid', '==', player).limit(1)))
        )
        if (users.some((snapshot) => snapshot.empty)) throw new InvalidRequestError('both players need an account')
        const userDocs = users.map((snapshot) => snapshot.docs[0])
        const streakDocs = await Promise.all(
            report.players.map((player) => transaction.get(db.collection('user-win-streaks').doc(player)))
        )

        const alreadyConfirmed = existing?.status === 'confirmed'
        transaction.set(resultRef, {
            matchId: report.matchId,
            game: report.game,
            players: report.players,
            reports: { ...existing?.reports, [uid]: report.winnerSlot },
            status: alreadyConfirmed ? 'confirmed' : outcome,
            disputed: outcome === 'conflict',
            updatedAt: Date.now(),
        })
        if (alreadyConfirmed || outcome === 'conflict') return { status: outcome }

        const names = userDocs.map((doc) => doc.data().userName ?? null)
        const confirmed = outcome === 'confirmed'
        const match = writeHistory(transaction, buildSession(session.exists ? session.data() : null, report, names, confirmed))
        if (!confirmed) return { status: outcome, match }

        writeGlobalStats(transaction, report)
        const ratings = writeRatings(transaction, report, userDocs, streakDocs)
        return { status: outcome, ratings, match }
    })
    if (match) await rememberReplay(match)

    if (status === 'conflict') {
        console.warn(`Players disagree on the result of match ${report.matchId} game ${report.game}`)
    }
    if (ratings) {
        await Promise.all([
            ...report.players.map(notifyProfileChanged),
            notifyRatingsChanged({ matchId: report.matchId, game: report.game, players: ratings }),
        ])
    }
    return status
}

module.exports = { reportMatchResult }
