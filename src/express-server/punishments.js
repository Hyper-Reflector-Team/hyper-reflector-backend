// Mutes, bans and the log of who did what. Only this process changes them, so it keeps the current ones in
// memory instead of reading the database on every request.
const { getFirestore } = require('firebase-admin/firestore')
const { isActive } = require('../shared/punishment')

const LOG_PAGE_SIZE = 30

const records = new Map()
let loading = null

const punishmentsRef = () => getFirestore().collection('moderation')
const logRef = () => getFirestore().collection('moderation-log')

function load() {
    loading ??= punishmentsRef()
        .where('isActive', '==', true)
        .get()
        .then(({ docs }) => docs.forEach((doc) => records.set(doc.id, doc.data())))
        .catch((error) => {
            loading = null
            throw error
        })
    return loading
}

const stillActive = (punishment) => (isActive(punishment) ? punishment : null)

async function getPunishments(uid) {
    await load()
    const record = records.get(uid)
    return { mute: stillActive(record?.mute), ban: stillActive(record?.ban) }
}

/** Newest first. */
async function listPunished() {
    await load()
    const newest = ({ mute, ban }) => Math.max(mute?.at ?? 0, ban?.at ?? 0)
    return [...records.values()]
        .map(({ uid, userName, mute, ban }) => ({ uid, userName, mute: stillActive(mute), ban: stillActive(ban) }))
        .filter(({ mute, ban }) => mute || ban)
        .sort((a, b) => newest(b) - newest(a))
}

/** Saves `changes` to a player's mute or ban together with its log entry. `userUpdate` changes their account too. */
async function savePunishment({ uid, userName }, changes, entry, userUpdate) {
    const record = { uid, userName, ...(await getPunishments(uid)), ...changes }
    record.isActive = !!(record.mute || record.ban)
    await getFirestore().runTransaction(async (transaction) => {
        transaction.set(punishmentsRef().doc(uid), record)
        transaction.set(logRef().doc(), entry)
        if (userUpdate) transaction.update(userUpdate.ref, userUpdate.changes)
    })
    if (record.isActive) records.set(uid, record)
    else records.delete(uid)
}

const addLogEntry = (entry) => logRef().doc().set(entry)

async function getLog(cursor) {
    let query = logRef().orderBy('at', 'desc').limit(LOG_PAGE_SIZE + 1)
    if (cursor) {
        const last = await logRef().doc(cursor).get()
        if (last.exists) query = query.startAfter(last)
    }
    const { docs } = await query.get()
    const page = docs.slice(0, LOG_PAGE_SIZE)
    return {
        entries: page.map((doc) => ({ id: doc.id, ...doc.data() })),
        nextCursor: docs.length > LOG_PAGE_SIZE ? page[page.length - 1].id : null,
    }
}

module.exports = { addLogEntry, getLog, getPunishments, listPunished, savePunishment }
