const { getFirestore, FieldValue } = require('firebase-admin/firestore')
const gravatar = require('gravatar.js')
const { InvalidRequestError } = require('./routeHelpers')

const db = getFirestore()

// Same rules as validateName in the app.
const NAME_PATTERN = /^[a-zA-Z0-9 _-]+$/
const MIN_NAME_LENGTH = 2
const MAX_NAME_LENGTH = 16
const MAX_EMAIL_LENGTH = 100

function validateUserName(value) {
    const name = typeof value === 'string' ? value.trim() : ''
    if (name.length < MIN_NAME_LENGTH || name.length > MAX_NAME_LENGTH || !NAME_PATTERN.test(name)) {
        throw new InvalidRequestError('invalid-user-name')
    }
    return name
}

async function findAllowedTitle(requested, assignedFlairs) {
    const publicTitles = (await db.collection('titles').doc('data').get()).data()?.titles
    const allowed = [publicTitles, assignedFlairs].flatMap((titles) => (Array.isArray(titles) ? titles : []))
    const title = allowed.find((option) => option?.title && option.title === requested?.title)
    if (!title) throw new InvalidRequestError('title-not-available')
    return title
}

async function resolveGravatar(email) {
    if (typeof email !== 'string' || email.length > MAX_EMAIL_LENGTH) throw new InvalidRequestError('invalid-gravatar')
    if (!email) return { gravEmail: '' }
    try {
        const picture = await gravatar.resolve(email)
        return picture ? { gravEmail: email, userProfilePic: picture } : { gravEmail: email }
    } catch {
        return { gravEmail: email, userProfilePic: null }
    }
}

/** Saves the parts of a profile that belong to the player. Anything else they send is ignored. Returns what changed. */
async function updateOwnProfile(uid, data) {
    if (!data || typeof data !== 'object') throw new InvalidRequestError('invalid-user-data')
    const snapshot = await db.collection('users').where('uid', '==', uid).limit(1).get()
    if (snapshot.empty) throw new InvalidRequestError('account-not-found')

    const { ref } = snapshot.docs[0]
    const current = snapshot.docs[0].data()
    const updates = {}

    if (data.userName !== undefined && data.userName !== current.userName) {
        updates.userName = validateUserName(data.userName)
        updates.userNameLower = updates.userName.toLowerCase()
        updates.knownAliases = FieldValue.arrayUnion(updates.userName)
    }
    if (data.userTitle !== undefined) updates.userTitle = await findAllowedTitle(data.userTitle, current.assignedFlairs)
    if (data.gravEmail !== undefined) Object.assign(updates, await resolveGravatar(data.gravEmail))

    if (Object.keys(updates).length) await ref.update(updates)
    return updates
}

module.exports = { updateOwnProfile, validateUserName }
