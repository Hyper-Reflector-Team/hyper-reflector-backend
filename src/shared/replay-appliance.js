const { connect } = require('net')

// The replay appliance runs on this machine and hands out one recording per match.
const SESSION_PORT = Number(process.env.VNEW_REPLAY_SESSION_PORT ?? 5000)
const REPLAY_PORT = Number(process.env.VNEW_REPLAY_PORT ?? 7002)
const REQUEST_TIMEOUT_MS = 1_000
const MAX_RESPONSE_LENGTH = 4096
const MAX_NAME_LENGTH = 15
const RECORDED_GAME = 'sfiii3nr1'
const INPUT_BYTES_PER_PLAYER = 5
const REQUEST_PREFIX = '--BEGIN--'
const RESPONSE_PREFIX = '--START--'
const SUFFIX = '--END--'

// The appliance stores names in small fixed-size ASCII fields.
const recordedName = (name, index) =>
    String(name ?? '').replace(/[^\x20-\x7e]/g, '').trim().slice(0, MAX_NAME_LENGTH) || `Player ${index + 1}`

function requestSession(options) {
    return new Promise((resolve, reject) => {
        const socket = connect(SESSION_PORT, '127.0.0.1')
        const timer = setTimeout(() => socket.destroy(new Error('timed out')), REQUEST_TIMEOUT_MS)
        let received = ''
        socket.setEncoding('utf8')
        socket.on('connect', () => socket.write(REQUEST_PREFIX + JSON.stringify(options) + SUFFIX))
        socket.on('error', reject)
        socket.on('close', () => {
            clearTimeout(timer)
            reject(new Error('closed without an answer'))
        })
        socket.on('data', (chunk) => {
            received += chunk
            if (received.length > MAX_RESPONSE_LENGTH) return socket.destroy(new Error('answer is too long'))
            if (!received.endsWith(SUFFIX)) return
            try {
                if (!received.startsWith(RESPONSE_PREFIX)) throw new Error('unexpected answer')
                resolve(JSON.parse(received.slice(RESPONSE_PREFIX.length, -SUFFIX.length)))
            } catch (err) {
                reject(err)
            }
            socket.destroy()
        })
    })
}

/** Resolves to null when the match can't be recorded, because a match must never wait on or fail over its replay. */
async function startRecording(gameName, playerNames) {
    if ((gameName || RECORDED_GAME) !== RECORDED_GAME) return null
    try {
        const { Code, Message, SessionId } = await requestSession({
            GameName: RECORDED_GAME,
            GameVersion: '0.5a',
            PlayerNames: playerNames.map(recordedName),
            MaxPlayerCount: playerNames.length,
            TotalInputSize: INPUT_BYTES_PER_PLAYER * playerNames.length,
        })
        if (Code !== 0 || !Number.isSafeInteger(SessionId) || SessionId <= 0) throw new Error(Message || 'refused')
        return { port: REPLAY_PORT, sessionId: SessionId }
    } catch (err) {
        console.warn(`Match will not be recorded, replay appliance: ${err.message}`)
        return null
    }
}

module.exports = { startRecording }
