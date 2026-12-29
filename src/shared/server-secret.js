function requireServerSecret(serverInfo) {
    if (typeof serverInfo.SERVER_SECRET !== 'string' || !serverInfo.SERVER_SECRET) {
        throw new Error('SERVER_SECRET is missing from keys/server.ts')
    }
}

function hasServerSecret(req, serverInfo) {
    return req.headers.authorization === `Bearer ${serverInfo.SERVER_SECRET}`
}

module.exports = { hasServerSecret, requireServerSecret }
