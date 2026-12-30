const fs = require('fs/promises')
const os = require('os')
const path = require('path')
const { getFirestore, FieldValue } = require('firebase-admin/firestore')
const { matchScore, simplify } = require('./playerNames')
const { InvalidRequestError, withUser } = require('./routeHelpers')

const db = getFirestore()
const REPLAY_DIR = process.env.VNEW_REPLAY_DIR ?? path.join(os.homedir(), 'replays/replay-data')
const REPLAY_FILE = /^(\d{13})\.replay$/
const FOOTER_BYTES = 8
const PAGE_SIZE = 20
const MAX_QUERY_LENGTH = 32
const HOUR = 60 * 60 * 1000
const MAX_AGE_MS = 7 * 24 * HOUR
const MAX_TOTAL_BYTES = Number(process.env.VNEW_REPLAY_MAX_BYTES ?? 2 * 1024 ** 3)

const replayDoc = (replayId) => db.collection('replays').doc(String(replayId))
const fileOf = (replayId) => path.join(REPLAY_DIR, `${replayId}.replay`)

let loading = null
/** The size of every replay known to be finished. */
const finished = new Map()

/** Read from the database once, then kept up to date here, because only this process changes it. */
function loadReplays() {
    loading ??= db
        .collection('replays')
        .get()
        .then((snapshot) => {
            const replays = new Map()
            for (const doc of snapshot.docs) addReplay(replays, doc.data())
            return replays
        })
        .catch((error) => {
            loading = null
            throw error
        })
    return loading
}

function addReplay(replays, { viewers, ...match }) {
    const known = replays.get(match.replayId)
    replays.set(match.replayId, { match, viewers: known?.viewers ?? new Set(viewers) })
}

/** Adds the replay to the same transaction as the match. Call rememberReplay with the match once that is saved. */
function writeReplay(transaction, match) {
    if (match.replayId) transaction.set(replayDoc(match.replayId), match, { merge: true })
}

async function rememberReplay(match) {
    // A failed load is tried again by the next request, which then reads this match from the database.
    const replays = await loading?.catch(() => null)
    if (replays && match.replayId) addReplay(replays, match)
}

/** The appliance ends a finished file with its own length, so anything else is still being recorded. */
async function isFinished(replayId) {
    if (finished.has(replayId)) return true
    let file
    try {
        file = await fs.open(fileOf(replayId))
        const { size } = await file.stat()
        if (size <= FOOTER_BYTES) return false
        const { buffer } = await file.read(Buffer.alloc(FOOTER_BYTES), 0, FOOTER_BYTES, size - FOOTER_BYTES)
        if (buffer.readBigUInt64LE() !== BigInt(size)) return false
        finished.set(replayId, size)
        return true
    } catch (error) {
        if (error.code !== 'ENOENT') console.error(`could not read replay ${replayId}`, error)
        return false
    } finally {
        await file?.close()
    }
}

const canSee = ({ mock, player1Uid, player2Uid }, uid) => !mock || player1Uid === uid || player2Uid === uid
const describe = ({ match, viewers }) => ({
    ...match,
    id: match.sessionId,
    replay: { id: match.replayId, views: viewers.size, size: finished.get(match.replayId) },
})

/** Newest first. The cursor is the id of the last replay on the previous page. */
async function listReplays({ query, cursor }, uid) {
    const term = typeof query === 'string' ? simplify(query.slice(0, MAX_QUERY_LENGTH)) : ''
    const before = Number(cursor) || Infinity
    const isMatch = ({ match }) =>
        match.replayId < before &&
        canSee(match, uid) &&
        (!term || [match.player1Name, match.player2Name].some((name) => name && matchScore(term, name) !== null))

    const found = [...(await loadReplays()).values()].filter(isMatch).sort((a, b) => b.match.replayId - a.match.replayId)
    const page = []
    for (const replay of found) {
        if (!(await isFinished(replay.match.replayId))) continue
        if (page.length === PAGE_SIZE) return { matches: page, nextCursor: page[PAGE_SIZE - 1].replay.id }
        page.push(describe(replay))
    }
    return { matches: page, nextCursor: null }
}

/** Adds `replay` to the matches that have one ready to watch. */
async function withReplays(matches) {
    if (!matches.some((match) => match.replayId)) return matches
    const replays = await loadReplays()
    return Promise.all(
        matches.map(async (match) => {
            const replay = replays.get(match.replayId)
            return replay && (await isFinished(match.replayId)) ? { ...match, replay: describe(replay).replay } : match
        })
    )
}

/** Every account counts as one view, however often it watches. */
async function countView({ match, viewers }, uid) {
    if (viewers.has(uid)) return
    viewers.add(uid)
    try {
        await replayDoc(match.replayId).update({ viewers: FieldValue.arrayUnion(uid) })
    } catch (error) {
        viewers.delete(uid)
        console.error(`could not count a view of replay ${match.replayId}`, error)
    }
}

async function openReplay({ replayId, watch }, uid) {
    const replay = (await loadReplays()).get(replayId)
    if (!replay || !canSee(replay.match, uid) || !(await isFinished(replayId))) {
        throw new InvalidRequestError('this replay is no longer available', 404)
    }
    if (watch === true) await countView(replay, uid)
    return { file: fileOf(replayId), views: replay.viewers.size }
}

async function removeReplay(replayId) {
    await fs.rm(fileOf(replayId), { force: true })
    finished.delete(replayId)
    const replays = await loadReplays()
    if (!replays.has(replayId)) return
    await replayDoc(replayId).delete()
    replays.delete(replayId)
}

/** Deletes replays after a week, or sooner, oldest first, when they take up too much space. */
async function removeOldReplays(now = Date.now()) {
    const files = []
    for (const name of await fs.readdir(REPLAY_DIR)) {
        const replayId = Number(REPLAY_FILE.exec(name)?.[1])
        if (!replayId) continue
        const { size, mtimeMs } = await fs.stat(path.join(REPLAY_DIR, name))
        files.push({ replayId, size, mtimeMs })
    }
    files.sort((a, b) => b.replayId - a.replayId)

    const expired = new Set([...(await loadReplays()).keys()].filter((replayId) => replayId < now - MAX_AGE_MS))
    let total = 0
    for (const { replayId, size, mtimeMs } of files) {
        total += size
        const isRecording = now - mtimeMs < HOUR
        if (isRecording) expired.delete(replayId)
        else if (total > MAX_TOTAL_BYTES || mtimeMs < now - MAX_AGE_MS) expired.add(replayId)
    }
    for (const replayId of expired) await removeReplay(replayId)
    return expired.size
}

function startReplayCleanup() {
    const run = () => removeOldReplays().catch((error) => console.error('could not remove old replays:', error.message))
    run()
    setInterval(run, HOUR).unref()
}

function registerReplayRoutes(app) {
    app.post('/replays/list', withUser(async (req, res, { uid }) => {
        res.json(await listReplays(req.body, uid))
    }))
    app.post('/replays/file', withUser(async (req, res, { uid }) => {
        const { file, views } = await openReplay(req.body, uid)
        res.set({ 'Content-Type': 'application/octet-stream', 'X-Replay-Views': String(views) })
        res.send(await fs.readFile(file))
    }))
}

module.exports = {
    listReplays,
    openReplay,
    registerReplayRoutes,
    rememberReplay,
    removeOldReplays,
    startReplayCleanup,
    withReplays,
    writeReplay,
}
