const Module = require('module')

const load = Module._load
Module._load = function (request, ...rest) {
    if (/keys[\\/]server(\.ts)?$/.test(request)) {
        return {
            COTURN_IP: '127.0.0.1',
            API_PORT: process.env.TEST_KEYS_API_PORT || '9',
            OWNER_UIDS: ['owner', 'owner-2'],
            SERVER_SECRET: process.env.TEST_KEYS_NO_SECRET ? undefined : 'stub-secret',
            MATCH_SECRET: process.env.TEST_KEYS_NO_MATCH_SECRET ? undefined : 'stub-match-secret-'.repeat(2),
        }
    }
    if (/keys[\\/]service_account_key\.json$/.test(request)) return { project_id: 'stub-project' }
    return load.call(this, request, ...rest)
}
