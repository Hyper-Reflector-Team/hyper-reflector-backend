/** Whether a mute or ban still counts. One without an end lasts until it's lifted. */
const isActive = (punishment, now = Date.now()) => !!punishment && (punishment.until === null || punishment.until > now)

module.exports = { isActive }
