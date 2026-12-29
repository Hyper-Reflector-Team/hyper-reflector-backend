const axios = require('axios')
const serverInfo = require('../../keys/server.ts')

const SIGNAL_PORT = process.env.VNEW_SIGNAL_PORT || serverInfo.SIGNAL_PORT || '3004'
const SIGNAL_HOST = process.env.VNEW_SIGNAL_HOST || serverInfo.COTURN_IP || '127.0.0.1'

/** Tells the websocket server to reload a player it may be showing to others. */
async function notifyProfileChanged(uid) {
    try {
        await axios.post(
            `http://${SIGNAL_HOST}:${SIGNAL_PORT}/internal/profile-changed`,
            { uid },
            { headers: { Authorization: `Bearer ${serverInfo.SERVER_SECRET}` }, timeout: 2500 }
        )
    } catch (error) {
        console.warn('Failed to notify websocket server about a profile change', error.message || error)
    }
}

module.exports = { notifyProfileChanged }
