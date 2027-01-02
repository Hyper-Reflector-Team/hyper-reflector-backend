// Keeps Cloudflare's relay inside its monthly data limit, and each player inside a daily one, so nobody can use
// up everyone's data. The numbers come from Cloudflare, so a modified app can't hide what it used. Whoever is over
// a limit gets no new login and the ones in use are revoked. That alone is not reliable, so logins must be short.
const { RelayUnavailableError } = require('./relay-errors')

const ANALYTICS = 'https://api.cloudflare.com/client/v4/graphql'
const REQUEST_TIMEOUT_MS = 8_000
const GB = 1e9
/** Applies until monthlyLimitGB is set. It counts both directions, although Cloudflare charges for one. */
const TEST_LIMIT_BYTES = 100e6
/** Both directions, so flooding others counts for the one who does it. Ten hours of play are about 0.4 GB. */
const PLAYER_LIMIT_GB = 1
const MAX_PLAYERS = 1000
const STOP_LOGINS_AT = 0.9
const CHECK_EVERY_MS = 60_000
/** How long an older number still counts while Cloudflare doesn't give a new one. */
const USAGE_VALID_MS = 30 * 60_000

const logins = new Map() // username -> { until, revoke, player }
let known // { account, token, day, at, sent, received, players }
let asking
let timer

const currentDay = () => new Date(Date.now()).toISOString().slice(0, 10)

const unknownUsage = (detail) => new RelayUnavailableError('the data used this month could not be checked', detail)

async function askUsage({ accountId, analyticsToken }) {
    if (!accountId || !analyticsToken) throw unknownUsage('accountId or analyticsToken is missing in keys/cloudflare.json')
    const today = currentDay()
    const since = (day) => `filter: { date_geq: "${day}", date_leq: "${today}" }`
    const query = `{ viewer { accounts(filter: { accountTag: "${accountId}" }) {
        month: callsTurnUsageAdaptiveGroups(limit: 1000, ${since(`${today.slice(0, 7)}-01`)}) { sum { egressBytes ingressBytes } }
        players: callsTurnUsageAdaptiveGroups(limit: ${MAX_PLAYERS}, ${since(today)}, orderBy: [sum_egressBytes_DESC]) {
            dimensions { customIdentifier }
            sum { egressBytes ingressBytes }
        }
    } } }`
    let status
    let answer
    try {
        const response = await fetch(ANALYTICS, {
            method: 'POST',
            headers: { Authorization: `Bearer ${analyticsToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ query }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        })
        status = response.status
        answer = await response.json()
    } catch {
        throw unknownUsage(status ? `odd answer with status ${status}` : 'Cloudflare did not answer')
    }
    const { month, players } = answer?.data?.viewer?.accounts?.[0] ?? {}
    if (answer?.errors?.length || !Array.isArray(month) || !Array.isArray(players)) {
        const message = String(answer?.errors?.[0]?.message ?? 'no data for this account')
        throw unknownUsage(`status ${status}: ${message.replaceAll(analyticsToken, '…').slice(0, 200)}`)
    }
    const total = (name) => month.reduce((sum, group) => sum + Number(group.sum[name]), 0)
    const usage = { sent: total('egressBytes'), received: total('ingressBytes') }
    if (!Number.isFinite(usage.sent + usage.received)) throw unknownUsage('the numbers make no sense')
    const byPlayer = new Map()
    for (const { dimensions, sum } of players) {
        const player = dimensions?.customIdentifier
        if (player) byPlayer.set(player, (byPlayer.get(player) ?? 0) + Number(sum.egressBytes) + Number(sum.ingressBytes))
    }
    return { ...usage, players: byPlayer }
}

async function currentUsage(key) {
    const isSame = known && known.account === key.accountId && known.token === key.analyticsToken && known.day === currentDay()
    const age = isSame ? Date.now() - known.at : Infinity
    if (age < CHECK_EVERY_MS) return known
    asking ??= askUsage(key)
        .then((usage) => {
            known = { ...usage, account: key.accountId, token: key.analyticsToken, day: currentDay(), at: Date.now() }
        })
        .finally(() => { asking = undefined })
    try {
        await asking
    } catch (err) {
        if (age > USAGE_VALID_MS) throw err
    }
    return known
}

async function getBudget(key) {
    const { sent, received, players } = await currentUsage(key)
    const isTesting = key.monthlyLimitGB === undefined
    const used = isTesting ? sent + received : sent
    const limit = isTesting ? TEST_LIMIT_BYTES : key.monthlyLimitGB * GB
    const playerLimit = (key.dailyPlayerLimitGB ?? PLAYER_LIMIT_GB) * GB
    return { used, limit, isTesting, playerLimit, players }
}

/** Throws when this month's data or the player's for today is used up, or when nobody knows. */
async function requireBudget(key, player) {
    const { used, limit, playerLimit, players } = await getBudget(key)
    if (used >= limit * STOP_LOGINS_AT) throw new RelayUnavailableError("this month's data is used up", undefined, 'relay-limit')
    if ((players.get(player) ?? 0) >= playerLimit) {
        throw new RelayUnavailableError("this player's data for today is used up", undefined, 'relay-player-limit')
    }
}

async function checkLogins(readKey) {
    for (const [username, { until }] of logins) if (until <= Date.now()) logins.delete(username)
    if (!logins.size) {
        clearInterval(timer)
        timer = undefined
        return
    }
    const { used, limit, playerLimit, players } = await getBudget(readKey())
    const isOver = (player) => used >= limit || (players.get(player) ?? 0) >= playerLimit
    const affected = [...logins].filter(([, { player }]) => isOver(player))
    if (!affected.length) return
    for (const [username, { revoke }] of affected) {
        if (await revoke().catch(() => false)) logins.delete(username)
    }
    const reason = used >= limit ? "this month's data is used up" : 'a player used up their data for today'
    const revoked = affected.filter(([username]) => !logins.has(username)).length
    console.warn(`Cloudflare relay: ${reason}, revoked ${revoked} of ${affected.length} logins`)
}

/** `revoke` resolves to true once Cloudflare accepted it. */
function rememberLogin({ username, player, ttlSeconds }, revoke, readKey) {
    logins.set(username, { until: Date.now() + ttlSeconds * 1000, revoke, player })
    timer ??= setInterval(() => checkLogins(readKey).catch((err) => console.warn(err.message)), CHECK_EVERY_MS).unref()
}

module.exports = { getBudget, rememberLogin, requireBudget }
