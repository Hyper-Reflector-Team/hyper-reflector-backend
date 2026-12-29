// Runs a Go util server with the match secret from keys/server.ts, so it only has to be set once.
const { spawn } = require('child_process')
const { requireMatchSecret } = require('../shared/match-ticket')

const MATCH_SECRET = requireMatchSecret(require('../../keys/server.ts'))
const child = spawn('go', ['run', `./${process.argv[2]}`], {
    cwd: __dirname,
    env: { ...process.env, MATCH_SECRET },
    stdio: 'inherit',
})
child.on('error', (error) => {
    console.error(`Could not start ${process.argv[2]}:`, error.message)
    process.exit(1)
})
child.on('exit', (code) => process.exit(code ?? 1))
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
