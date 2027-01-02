const { getUserDocByUid, toPublicProfile } = require('./firebaseCalls')
const { addLogEntry, getLog, getPunishments, listPunished, savePunishment } = require('./punishments')
const { InvalidRequestError, withUser } = require('./routeHelpers')
const { notifyProfileChanged } = require('./socketNotifier')
const { isOwner, isStaff, roleOf } = require('../shared/roles')

const MINUTE_MS = 60_000
/** Null lasts until it's lifted. */
const MUTE_MINUTES = [10, 60, 1440, 10_080, null]
const BAN_MINUTES = [1440, 10_080, 43_200, null]
const MAX_REASON_LENGTH = 200
const MAX_LOGGED_TEXT = 300

async function getRole(uid) {
    if (isOwner(uid)) return 'owner'
    return roleOf((await getUserDocByUid(uid))?.data())
}

/** Nobody can act on an owner or on themselves, and only owners can act on moderators. */
function canModerate(by, target) {
    if (by.uid === target.uid || target.role === 'owner' || !isStaff(by.role)) return false
    return by.role === 'owner' || target.role === 'user'
}

async function findPlayer(uid) {
    const doc = typeof uid === 'string' && uid ? await getUserDocByUid(uid) : null
    if (!doc) throw new InvalidRequestError('account-not-found', 404)
    const data = doc.data()
    return { uid, userName: data.userName ?? uid, role: roleOf(data), ref: doc.ref }
}

const withRole = (isAllowed, handler) =>
    withUser(async (req, res, { uid }) => {
        const role = await getRole(uid)
        if (!isAllowed(role)) throw new InvalidRequestError('not-allowed', 403)
        await handler(req, res, { uid, role })
    })
const withStaff = (handler) => withRole(isStaff, handler)
const withOwner = (handler) => withRole((role) => role === 'owner', handler)

/** Adds what the viewer may know. `isPriority` is only there for owners, and `moderation` only for staff. */
async function profileSeenBy(viewerUid, profile) {
    const by = { uid: viewerUid, role: await getRole(viewerUid) }
    const { role: _role, isPriority = false, ...ownProfile } = profile
    const target = { uid: profile.uid, role: roleOf(profile) }
    const visible = by.uid === target.uid ? { ...ownProfile, isModerator: isStaff(target.role) } : toPublicProfile(profile)
    if (by.role === 'owner') Object.assign(visible, { isPriority, isOwner: target.role === 'owner' })
    if (isStaff(by.role)) visible.moderation = { canModerate: canModerate(by, target) }
    return visible
}

async function findTarget(by, uid) {
    const target = await findPlayer(uid)
    if (!canModerate(by, target)) throw new InvalidRequestError('not-allowed', 403)
    return target
}

async function logEntry(by, target, action, details = {}) {
    const byName = (await getUserDocByUid(by.uid))?.data().userName ?? by.uid
    return { action, targetUid: target.uid, targetName: target.userName, byUid: by.uid, byName, at: Date.now(), ...details }
}

async function punish(kind, by, { targetUid, minutes, reason }) {
    const allowed = kind === 'ban' ? BAN_MINUTES : MUTE_MINUTES
    const text = typeof reason === 'string' ? reason.trim().slice(0, MAX_REASON_LENGTH) : ''
    if (!allowed.includes(minutes)) throw new InvalidRequestError('invalid-duration')
    if (kind === 'ban' && !text) throw new InvalidRequestError('reason-required')

    const target = await findTarget(by, targetUid)
    const entry = await logEntry(by, target, kind, { reason: text, minutes })
    const { at, byUid, byName } = entry
    const until = minutes === null ? null : at + minutes * MINUTE_MS
    // A banned moderator doesn't get the role back when the ban ends.
    const demotion = kind === 'ban' && target.role === 'moderator' && { ref: target.ref, changes: { role: 'user' } }
    await savePunishment(target, { [kind]: { reason: text, until, at, byUid, byName } }, entry, demotion)
    await notifyProfileChanged(target.uid)
}

async function lift(kind, by, { targetUid }) {
    const target = await findTarget(by, targetUid)
    if (!(await getPunishments(target.uid))[kind]) return
    await savePunishment(target, { [kind]: null }, await logEntry(by, target, `un${kind}`))
    await notifyProfileChanged(target.uid)
}

async function setModerator(by, { targetUid, isModerator }) {
    if (typeof isModerator !== 'boolean') throw new InvalidRequestError('invalid-role')
    const target = await findPlayer(targetUid)
    if (target.role === 'owner') throw new InvalidRequestError('not-allowed', 403)
    if ((await getPunishments(target.uid)).ban) throw new InvalidRequestError('player-banned')
    if ((target.role === 'moderator') === isModerator) return
    await target.ref.update({ role: isModerator ? 'moderator' : 'user' })
    await addLogEntry(await logEntry(by, target, isModerator ? 'add-moderator' : 'remove-moderator'))
    await notifyProfileChanged(target.uid)
}

async function setPriority({ targetUid, isPriority }) {
    if (typeof isPriority !== 'boolean') throw new InvalidRequestError('invalid-priority')
    const target = await findPlayer(targetUid)
    await target.ref.update({ isPriority })
    await notifyProfileChanged(target.uid)
}

async function describePlayer(by, { targetUid }) {
    const target = await findPlayer(targetUid)
    const { uid, userName } = target
    return { uid, userName, canModerate: canModerate(by, target), ...(await getPunishments(uid)) }
}

/** The websocket server deletes chat messages itself and only reports them here. */
async function logDeletedMessage({ byUid, targetUid, targetName, text }) {
    const target = { uid: String(targetUid), userName: String(targetName) }
    await addLogEntry(await logEntry({ uid: String(byUid) }, target, 'delete-message', { reason: String(text).slice(0, MAX_LOGGED_TEXT) }))
}

function registerModerationRoutes(app) {
    const staffRoutes = {
        player: (by, body) => describePlayer(by, body),
        mute: (by, body) => punish('mute', by, body),
        unmute: (by, body) => lift('mute', by, body),
        ban: (by, body) => punish('ban', by, body),
        unban: (by, body) => lift('ban', by, body),
        list: async () => ({ players: await listPunished() }),
        log: (_by, body) => getLog(typeof body.cursor === 'string' ? body.cursor : null),
    }
    const ownerRoutes = {
        'set-moderator': setModerator,
        'set-priority': (_by, body) => setPriority(body),
    }
    const register = (path, guard, routes) => {
        for (const [name, handler] of Object.entries(routes)) {
            app.post(`${path}/${name}`, guard(async (req, res, by) => res.json((await handler(by, req.body)) ?? { ok: true })))
        }
    }
    register('/mod', withStaff, staffRoutes)
    register('/admin', withOwner, ownerRoutes)
}

module.exports = { logDeletedMessage, profileSeenBy, registerModerationRoutes, withOwner }
