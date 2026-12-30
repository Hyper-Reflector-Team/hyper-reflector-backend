const { createHmac, timingSafeEqual } = require('crypto')

// Must stay in step with src/util-servers/matchticket, which verifies these in Go.
const TICKET_TTL_MS = 4 * 60 * 60 * 1000
const MIN_SECRET_LENGTH = 32

const sign = (body, secret) => createHmac('sha256', secret).update(body).digest('base64url')

function requireMatchSecret(serverInfo) {
    const secret = serverInfo.MATCH_SECRET
    if (typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH) {
        throw new Error(`MATCH_SECRET in keys/server.ts must be at least ${MIN_SECRET_LENGTH} characters`)
    }
    return secret
}

// `replayId` and `mock` are left out of the ticket when they are undefined.
function createMatchTicket(
    { matchId, uid, peerUid, slot, ranked, replayId, mock },
    secret,
    now = Date.now(),
    ttlMs = TICKET_TTL_MS
) {
    const claims = { matchId, uid, peerUid, slot, ranked, replayId, mock, exp: now + ttlMs }
    const body = Buffer.from(JSON.stringify(claims)).toString('base64url')
    return `${body}.${sign(body, secret)}`
}

function verifyMatchTicket(ticket, secret, now = Date.now()) {
    if (typeof ticket !== 'string') return null
    const [body, signature, extra] = ticket.split('.')
    if (!body || !signature || extra !== undefined) return null

    const expected = Buffer.from(sign(body, secret))
    const received = Buffer.from(signature)
    if (expected.length !== received.length || !timingSafeEqual(expected, received)) return null

    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    return claims.exp > now ? claims : null
}

module.exports = { createMatchTicket, requireMatchSecret, verifyMatchTicket }
