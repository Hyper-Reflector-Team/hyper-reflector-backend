const { existsSync } = require('fs')

// The secret is read when the hole puncher starts, so pm2 never stores it. `exec` then replaces the shell.
const startHolePuncher = `
MATCH_SECRET=$(node -p "require('./src/shared/match-ticket').requireMatchSecret(require('./keys/server.ts'))") || exit 1
export MATCH_SECRET
exec ./bin/holepunch
`

// The replay appliance is built from the emulator repo and copied to the server by hand.
const REPLAY_APPLIANCE = '/home/runner/replay-appliance/ReplayAppliance'
// It writes to `replay-data` in here, which is where the API reads replays from.
const REPLAY_HOME = '/home/runner/replays'

// Forwards match streams. Streaming is off on machines that don't have it.
const MEDIA_SERVER = '/home/runner/mediamtx/mediamtx'
const canStream = existsSync(MEDIA_SERVER)
const streamSettings = canStream ? { VNEW_STREAMS: '1', VNEW_STREAM_USAGE_FILE: '/home/runner/mediamtx/usage.json' } : {}

const behindProxy = { env: { VNEW_TRUST_PROXY: '1' } }

const service = (name, script, options = {}) => ({ name, script, cwd: __dirname, ...options })

module.exports = {
    apps: [
        service('express', './src/express-server/v2Express.js', {
            env: { ...behindProxy.env, VNEW_REPLAY_DIR: `${REPLAY_HOME}/replay-data` },
        }),
        service('sockets', './dist/websocket-server/server.js', { env: { ...behindProxy.env, ...streamSettings } }),
        service('holepuncher', '/bin/bash', { args: ['-c', startHolePuncher], interpreter: 'none' }),
        service('spectate-relay', './bin/spectate-relay', { interpreter: 'none' }),
        service('replays', REPLAY_APPLIANCE, {
            args: ['replay-appliance'],
            cwd: REPLAY_HOME,
            interpreter: 'none',
            // Time to finish the recordings that are still running.
            kill_timeout: 10_000,
        }),
        ...(canStream ? [service('media', MEDIA_SERVER, { args: ['./deploy/mediamtx.yml'], interpreter: 'none' })] : []),
    ],
}
