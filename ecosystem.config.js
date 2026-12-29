// The secret is read when the hole puncher starts, so pm2 never stores it. `exec` then replaces the shell.
const startHolePuncher = `
MATCH_SECRET=$(node -p "require('./src/shared/match-ticket').requireMatchSecret(require('./keys/server.ts'))") || exit 1
export MATCH_SECRET
exec ./bin/holepunch
`

const behindProxy = { env: { VNEW_TRUST_PROXY: '1' } }

const service = (name, script, options = {}) => ({ name, script, cwd: __dirname, ...options })

module.exports = {
    apps: [
        service('express', './src/express-server/v2Express.js', behindProxy),
        service('sockets', './dist/websocket-server/server.js', behindProxy),
        service('holepuncher', '/bin/bash', { args: ['-c', startHolePuncher], interpreter: 'none' }),
        service('spectate-relay', './bin/spectate-relay', { interpreter: 'none' }),
    ],
}
