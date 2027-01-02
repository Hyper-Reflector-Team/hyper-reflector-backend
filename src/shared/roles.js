// Not written straight into require(), or the build would try to include the keys.
const KEYS = '../../keys/server.ts'
const serverInfo = require(KEYS)

// Owners are only ever set in keys/server.ts on the server, so nothing in the app or the database can add one.
const isOwner = (uid) => Array.isArray(serverInfo.OWNER_UIDS) && serverInfo.OWNER_UIDS.includes(uid)

function roleOf(user) {
    if (isOwner(user?.uid)) return 'owner'
    return user?.role === 'moderator' ? 'moderator' : 'user'
}

const isStaff = (role) => role === 'owner' || role === 'moderator'

/** Priority users can always watch a stream, even when that takes another viewer's place. */
const hasPriority = (user) => user?.isPriority === true || isOwner(user?.uid)

module.exports = { hasPriority, isOwner, isStaff, roleOf }
