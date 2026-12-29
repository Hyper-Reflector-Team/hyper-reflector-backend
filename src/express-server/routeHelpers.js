const { getAuth } = require('firebase-admin/auth')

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

function withUser(handler) {
    return async (req, res) => {
        let user
        try {
            user = await getAuth().verifyIdToken(req.body.idToken)
        } catch (err) {
            console.log('user touched api without being logged in', err)
            return res.status(403).json({ error: 'unauthorized' })
        }

        try {
            await handler(req, res, user)
        } catch (err) {
            sendError(req, res, err)
        }
    }
}

module.exports = { InvalidRequestError, sendError, withUser }
