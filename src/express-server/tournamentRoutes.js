const data = require('./tournamentData')
const { searchPlayers } = require('./playerNames')
const { sendError, withUser } = require('./routeHelpers')

const WEB_ORIGINS = (process.env.VNEW_WEB_ORIGINS || 'https://hyper-reflector.com,https://www.hyper-reflector.com').split(',')

/** Lets the website call the tournament routes. The desktop app does not need this. */
function allowWebsite(req, res, next) {
    res.vary('Origin')
    if (WEB_ORIGINS.includes(req.headers.origin)) {
        res.set({
            'Access-Control-Allow-Origin': req.headers.origin,
            'Access-Control-Allow-Methods': 'GET, POST',
            'Access-Control-Allow-Headers': 'Content-Type',
            'Access-Control-Max-Age': '86400',
        })
    }
    if (req.method === 'OPTIONS') return res.status(204).end()
    next()
}

function registerTournamentRoutes(app) {
    const publicRoute = (path, handler) =>
        app.get(path, async (req, res) => {
            try {
                res.json(await handler(req))
            } catch (err) {
                sendError(req, res, err)
            }
        })

    publicRoute('/tournaments', ({ query }) => data.listTournaments(query.limit, query.cursor))
    publicRoute('/tournaments/:id', ({ params }) => data.getTournamentView(params.id))

    const userRoutes = {
        create: (body, uid) => data.createTournament(body, uid),
        update: (body, uid) => data.updateTournament(body.tournamentId, body, uid),
        'own-unlisted': (body, uid) => data.listOwnUnlisted(uid),
        'set-check-in': (body, uid) => data.setCheckIn(body.tournamentId, body.open, uid),
        'check-in': (body, uid) => data.checkIn(body.tournamentId, body, uid),
        'remove-absent': (body, uid) => data.removeAbsent(body.tournamentId, uid),
        'add-co-organizer': (body, uid) => data.addCoOrganizer(body.tournamentId, body.uid, uid),
        'remove-co-organizer': (body, uid) => data.removeCoOrganizer(body.tournamentId, body.uid, uid),
        register: (body, uid) => data.register(body.tournamentId, uid),
        withdraw: (body, uid) => data.withdraw(body.tournamentId, uid),
        'search-players': async (body) => ({ players: await searchPlayers(body.query) }),
        'add-player': (body, uid) => data.addPlayer(body.tournamentId, { uid: body.uid, name: body.name }, uid),
        'add-mock-players': (body, uid) => data.addMockPlayers(body.tournamentId, body.count, uid),
        'rename-player': (body, uid) => data.renamePlayer(body.tournamentId, body, uid),
        'link-player': (body, uid) => data.linkPlayer(body.tournamentId, body, uid),
        'unlink-player': (body, uid) => data.unlinkPlayer(body.tournamentId, body, uid),
        'remove-player': (body, uid) => data.removePlayer(body.tournamentId, body.uid, uid),
        'set-seeds': (body, uid) => data.setSeeds(body.tournamentId, body.uids, uid),
        'generate-bracket': (body, uid) => data.generateBracket(body.tournamentId, uid),
        start: (body, uid) => data.startTournament(body.tournamentId, uid),
        pause: (body, uid) => data.pauseTournament(body.tournamentId, uid),
        resume: (body, uid) => data.resumeTournament(body.tournamentId, uid),
        cancel: (body, uid) => data.cancelTournament(body.tournamentId, uid),
        delete: (body, uid) => data.deleteTournament(body.tournamentId, uid),
        'assign-slot': (body, uid) => data.assignSlot(body.tournamentId, body, uid),
        'report-match': (body, uid) => data.reportMatch(body.tournamentId, body, uid),
        'revert-match': (body, uid) => data.revertMatch(body.tournamentId, body.matchId, uid),
        disqualify: (body, uid) => data.disqualify(body.tournamentId, body.uid, uid),
        'bring-back': (body, uid) => data.bringBack(body.tournamentId, body.uid, uid),
        'player-history': (body) => data.getPlayerTournamentHistory(body.uid, body.limit, body.cursor),
    }
    for (const [name, handler] of Object.entries(userRoutes)) {
        app.post(`/tournament/${name}`, withUser(async (req, res, { uid }) => {
            res.json(await handler(req.body, uid))
        }))
    }
}

module.exports = { allowWebsite, registerTournamentRoutes }
