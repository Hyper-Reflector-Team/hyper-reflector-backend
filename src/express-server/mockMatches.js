const { randomUUID } = require('crypto')
const { MOCK_PLAYER, isTestAccount } = require('../shared/mock-players')
const { InvalidRequestError } = require('./routeHelpers')
const { createMatchTicket, requireMatchSecret } = require('../shared/match-ticket')
const { startRecording } = require('../shared/replay-appliance')
const { RelayUnavailableError, createRelayLogin } = require('../shared/relay-login')
const serverInfo = require('../../keys/server.ts')

const MATCH_SECRET = requireMatchSecret(serverInfo)
const RELAY_TEST_SECONDS = 60 * 60

async function startMockMatch({ gameName, playerSlot, playerName }, uid) {
    if (!isTestAccount(uid)) throw new InvalidRequestError('mock matches are not saved for this account', 403)
    if (gameName != null && typeof gameName !== 'string') throw new InvalidRequestError('invalid game')
    if (playerSlot !== 0 && playerSlot !== 1) throw new InvalidRequestError('invalid player slot')

    const names = playerSlot === 0 ? [playerName, MOCK_PLAYER.userName] : [MOCK_PLAYER.userName, playerName]
    const matchId = randomUUID()
    const replay = await startRecording(gameName, names)
    const claims = { matchId, uid, peerUid: MOCK_PLAYER.uid, slot: playerSlot, ranked: false, mock: true }
    const ticket = createMatchTicket({ ...claims, replayId: replay?.sessionId }, MATCH_SECRET)
    return { matchId, ticket, replay }
}

/** Lets a mock match run through Cloudflare. Only for test accounts, because the traffic can cost money. */
async function startRelayTest(uid) {
    if (!isTestAccount(uid)) throw new InvalidRequestError('this account cannot test the relay', 403)
    try {
        return await createRelayLogin(RELAY_TEST_SECONDS, uid)
    } catch (err) {
        if (!(err instanceof RelayUnavailableError)) throw err
        console.warn(err.message)
        throw new InvalidRequestError(err.reason, 503)
    }
}

module.exports = { startMockMatch, startRelayTest }
