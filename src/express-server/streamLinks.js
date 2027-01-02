// The same rules as the app's src/tournaments/streamLinks.ts.

const TWITCH_HOSTS = ['twitch.tv', 'www.twitch.tv', 'm.twitch.tv']
const YOUTUBE_HOSTS = ['youtube.com', 'www.youtube.com', 'm.youtube.com']
const TWITCH_PAGES = ['directory', 'downloads', 'jobs', 'p', 'search', 'settings', 'subscriptions', 'videos', 'wallet']
const VIDEO_ID = /^[\w-]{11}$/

/** Returns the plain address of a Twitch or YouTube stream, or null for anything else. */
function cleanStreamLink(text) {
    if (typeof text !== 'string' || text.length > 300) return null
    let url
    try {
        url = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `https://${text.trim()}`)
    } catch {
        return null
    }
    const [first = '', second = ''] = url.pathname.split('/').filter(Boolean)

    if (TWITCH_HOSTS.includes(url.hostname)) {
        if (first === 'videos') return /^\d{1,20}$/.test(second) ? `https://www.twitch.tv/videos/${second}` : null
        const name = first.toLowerCase()
        return /^\w{3,25}$/.test(name) && !TWITCH_PAGES.includes(name) ? `https://www.twitch.tv/${name}` : null
    }
    if (YOUTUBE_HOSTS.includes(url.hostname) || url.hostname === 'youtu.be') {
        if (first === 'channel') return /^UC[\w-]{22}$/.test(second) ? `https://www.youtube.com/channel/${second}/live` : null
        const id = url.hostname === 'youtu.be' ? first : first === 'watch' ? url.searchParams.get('v') : ['live', 'embed'].includes(first) ? second : ''
        return VIDEO_ID.test(id ?? '') ? `https://www.youtube.com/watch?v=${id}` : null
    }
    return null
}

module.exports = { cleanStreamLink }
