/** `code` tells apps what to say. `reason` can be shown to players. `detail` is only for the log. Neither holds the key. */
class RelayUnavailableError extends Error {
    constructor(reason, detail, code = 'relay-unavailable') {
        super(`Cloudflare relay: ${reason}${detail ? ` (${detail})` : ''}`)
        this.reason = reason
        this.code = code
    }
}

module.exports = { RelayUnavailableError }
