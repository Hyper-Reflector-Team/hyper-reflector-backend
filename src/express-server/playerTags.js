const { randomInt } = require('crypto')
const { getFirestore } = require('firebase-admin/firestore')
const { rememberPlayer } = require('./playerNames')

const db = getFirestore()
const TRIES_PER_LENGTH = 8
/** Longer tags are only used once most of the shorter ones are taken. */
const LENGTHS = [4, 5, 6, 7]

const giving = new Map() // uid -> promise, since a player who signs in is looked up several times at once

/** Returns the player's tag, or null when this one is taken. */
const claimTag = (uid, tag) =>
    db.runTransaction(async (transaction) => {
        const [user] = (await transaction.get(db.collection('users').where('uid', '==', uid).limit(1))).docs
        if (!user) throw new Error('account not found')
        if (user.data().tag) return user.data().tag
        const claim = db.collection('player-tags').doc(tag)
        if ((await transaction.get(claim)).exists) return null
        transaction.set(claim, { uid })
        transaction.update(user.ref, { tag })
        return tag
    })

async function giveTag(uid, pick = randomInt) {
    for (const length of LENGTHS) {
        for (let i = 0; i < TRIES_PER_LENGTH; i++) {
            const tag = await claimTag(uid, String(pick(10 ** (length - 1), 10 ** length)))
            if (!tag) continue
            await rememberPlayer({ uid, tag })
            return tag
        }
    }
    throw new Error('no free tag found')
}

/**
 * Adds the number that tells players with the same name apart. It never changes. Players get it the first time anyone
 * looks them up, so older accounts need no update. When that fails, the next lookup tries again.
 */
async function withTag(user) {
    if (!user?.uid || user.tag) return user
    const { uid } = user
    if (!giving.has(uid)) giving.set(uid, giveTag(uid).finally(() => giving.delete(uid)))
    try {
        return { ...user, tag: await giving.get(uid) }
    } catch (err) {
        console.warn(`Could not give ${uid} a tag:`, err.message)
        return user
    }
}

module.exports = { giveTag, withTag }
