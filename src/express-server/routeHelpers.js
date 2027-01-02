const { getAuth } = require('firebase-admin/auth')
const { getPunishments } = require('./punishments')

class InvalidRequestError extends Error {
    constructor(message, status = 400) {
        super(message)
        this.status = status
    }
}

function sendError(req, res, err) {
    if (err instanceof InvalidRequestError) return res.status(err.status).json({ error: err.message })
    console.error(`${req.path} failed`, err)
    res.status(500).json({ error: 'Server error' })
}

/** Every route that needs a login goes through here, which is also what keeps banned players out. */
function withUser(handler, { allowBanned = false } = {}) {
    return async (req, res) => {
        let user
        try {
            user = await getAuth().verifyIdToken(req.body.idToken)
        } catch (err) {
            console.log('user touched api without being logged in', err)
            return res.status(403).json({ error: 'unauthorized' })
        }

        try {
            const { ban } = allowBanned ? {} : await getPunishments(user.uid)
            if (ban) return res.status(403).json({ error: 'banned', reason: ban.reason, until: ban.until })
            await handler(req, res, user)
        } catch (err) {
            sendError(req, res, err)
        }
    }
}

module.exports = { InvalidRequestError, sendError, withUser }
