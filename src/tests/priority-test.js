const { spawn } = require('child_process')
const http = require('http')
const path = require('path')

const PORT = Number(process.env.TEST_PRIORITY_PORT ?? 3935)
const fixture = (name) => path.join(__dirname, 'fixtures', name)
let failures = 0

function check(name, passed, detail) {
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}${passed ? '' : ` ${JSON.stringify(detail)}`}`)
    if (!passed) failures++
}

async function post(url, idToken, body) {
    const response = await fetch(`http://127.0.0.1:${PORT}${url}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ idToken, ...body }),
    })
    return { status: response.status, ...(await response.json()) }
}

const profile = (viewer, userUID) => post('/get-user-data', viewer, { userUID })
const setPriority = (viewer, targetUid, isPriority) => post('/admin/set-priority', viewer, { targetUid, isPriority })

async function runTests(notified) {
    check('owners see that a player has no priority', (await profile('owner', 'player')).isPriority === false)
    check('players cannot give themselves priority', (await setPriority('player', 'player', true)).status === 403)
    await post('/update-user-data', 'player', { userData: { isPriority: true } })
    check('or save it with their profile', (await profile('owner', 'player')).isPriority === false)
    check('the old admin role gives no rights', (await setPriority('old-admin', 'player', true)).status === 403)
    check('a login is needed', (await setPriority('nobody', 'player', true)).status === 403)
    check('it has to be true or false', (await setPriority('owner', 'player', 'yes')).status === 400)
    check('unknown players are refused', (await setPriority('owner', 'missing', true)).status === 404)

    notified.length = 0
    const given = await setPriority('owner', 'player', true)
    await new Promise((resolve) => setTimeout(resolve, 200))
    check('owners can give it', given.status === 200 && (await profile('owner', 'player')).isPriority === true, given)
    check('the websocket server hears about it', notified.join() === '/internal/profile-changed player', notified)
    check('players do not see that they have it', !('isPriority' in (await profile('player', 'player'))))
    check('players do not see it on others', !('isPriority' in (await profile('player', 'owner'))))
    await setPriority('owner', 'player', false)
    check('owners can take it back', (await profile('owner', 'player')).isPriority === false)
}

async function main() {
    const notified = []
    const sockets = http.createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk
        notified.push(`${req.url} ${JSON.parse(body).uid}`)
        res.end('{}')
    })
    await new Promise((resolve) => sockets.listen(0, '127.0.0.1', resolve))
    const api = spawn(process.execPath, ['-r', fixture('stub-keys.js'), fixture('api-server.js')], {
        env: { ...process.env, TEST_API_PORT: String(PORT), VNEW_SIGNAL_PORT: String(sockets.address().port) },
        stdio: ['ignore', 'pipe', 'inherit'],
    })
    try {
        await new Promise((resolve, reject) => {
            api.stdout.on('data', (data) => String(data).includes('listening on port') && resolve())
            api.once('exit', (code) => reject(new Error(`The API exited with ${code}`)))
        })
        await runTests(notified)
    } finally {
        api.kill()
        sockets.close()
    }
    console.log(failures ? `\n${failures} failed` : '\nAll passed')
    process.exit(failures ? 1 : 0)
}

main().catch((error) => {
    console.error(error)
    process.exit(1)
})
