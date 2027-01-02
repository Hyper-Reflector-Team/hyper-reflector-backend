const axios = require('axios')
const serverInfo = require('../../keys/server.ts')

const SIGNAL_PORT = process.env.VNEW_SIGNAL_PORT || serverInfo.SIGNAL_PORT || '3004'
const SIGNAL_HOST = process.env.VNEW_SIGNAL_HOST || '127.0.0.1'

async function notifySockets(event, body) {
    try {
        await axios.post(`http://${SIGNAL_HOST}:${SIGNAL_PORT}/internal/${event}`, body, {
            headers: { Authorization: `Bearer ${serverInfo.SERVER_SECRET}` },
            timeout: 2500,
        })
    } catch (error) {
        console.warn(`Failed to notify the websocket server: ${event}`, error.message || error)
    }
}

/** Tells the websocket server to reload a player it may be showing to others. */
const notifyProfileChanged = (uid) => notifySockets('profile-changed', { uid })

/** Tells everyone who has this tournament open in the app to load it again. */
const notifyTournamentChanged = (tournamentId) => notifySockets('tournament-changed', { tournamentId })

/** Tells both players of a game how its confirmed result changed their Elo. */
const notifyRatingsChanged = (change) => notifySockets('ratings-changed', change)

module.exports = { notifyProfileChanged, notifyRatingsChanged, notifyTournamentChanged }
