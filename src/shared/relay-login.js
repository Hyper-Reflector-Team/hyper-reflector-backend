const { createHmac } = require('crypto')
const { readFileSync } = require('fs')
const { join } = require('path')
const { rememberLogin, requireBudget } = require('./relay-budget')
const { RelayUnavailableError } = require('./relay-errors')

// Read every time, so a new key works without a restart.
const KEY_FILE = join(__dirname, '../../keys/cloudflare.json')
const API = 'https://rtc.live.cloudflare.com/v1/turn/keys'
const REQUEST_TIMEOUT_MS = 4_000

const isKeyPart = (value) => typeof value === 'string' && /^[\w-]+$/.test(value)

/** Without a monthlyLimitGB, the small limit for testing applies. */
function readKey(file = KEY_FILE) {
    try {
        const { turnKeyId, turnKeyApiToken, accountId, analyticsToken, monthlyLimitGB, dailyPlayerLimitGB } = JSON.parse(readFileSync(file, 'utf8'))
        const isLimitFine = [monthlyLimitGB, dailyPlayerLimitGB].every(
            (limit) => limit === undefined || (Number.isFinite(limit) && limit >= 0)
        )
        if (isKeyPart(turnKeyId) && isKeyPart(turnKeyApiToken) && isLimitFine) {
            return {
                turnKeyId,
                turnKeyApiToken,
                accountId: isKeyPart(accountId) ? accountId : undefined,
                analyticsToken: isKeyPart(analyticsToken) ? analyticsToken : undefined,
                monthlyLimitGB,
                dailyPlayerLimitGB,
            }
        }
    } catch {
        // The parser quotes what it read, so its message stays out of the log.
    }
    throw new RelayUnavailableError('the relay is not set up on the server')
}

/** How Cloudflare counts a player's data. It can't be traced back to the account without the key. */
const playerLabel = (uid, { turnKeyApiToken }) => createHmac('sha256', turnKeyApiToken).update(uid).digest('hex').slice(0, 32)

async function requestLogin(ttlSeconds, player, { turnKeyId, turnKeyApiToken }) {
    try {
        const response = await fetch(`${API}/${turnKeyId}/credentials/generate-ice-servers`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${turnKeyApiToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ttl: ttlSeconds, customIdentifier: player }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        if (!response.ok) throw new RelayUnavailableError(`Cloudflare refused with status ${response.status}`)
        return [(await response.json()).iceServers].flat().find((server) => server?.username && server.credential)
    } catch (err) {
        if (err instanceof RelayUnavailableError) throw err
        throw new RelayUnavailableError('Cloudflare did not answer')
    }
}

async function revokeLogin(username, { turnKeyId, turnKeyApiToken }) {
    const response = await fetch(`${API}/${turnKeyId}/credentials/${encodeURIComponent(username)}/revoke`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${turnKeyApiToken}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    return response.ok
}

/** Gets a login that lets this player use Cloudflare's relay until it runs out. */
async function createRelayLogin(ttlSeconds, uid, keyFile = KEY_FILE) {
    const key = readKey(keyFile)
    const player = playerLabel(uid, key)
    await requireBudget(key, player)
    const login = await requestLogin(ttlSeconds, player, key)
    if (!login) throw new RelayUnavailableError('Cloudflare gave no login')
    rememberLogin(
        { username: login.username, player, ttlSeconds },
        () => revokeLogin(login.username, key),
        () => readKey(keyFile)
    )
    return { username: login.username, credential: login.credential }
}

module.exports = { RelayUnavailableError, createRelayLogin, readKey }
