const { getFirestore, FieldValue } = require('firebase-admin/firestore')
const { randomUUID } = require('crypto')
const { isDeepStrictEqual } = require('util')
const engine = require('./tournamentEngine')
const { InvalidRequestError } = require('./routeHelpers')
const { createCache } = require('./tournamentCache')
const { getPlayerLooks } = require('./playerNames')
const { cleanStreamLink } = require('./streamLinks')
const { notifyTournamentChanged } = require('./socketNotifier')

const db = getFirestore()
const usersRef = db.collection('users')
const tournamentsRef = db.collection('tournaments')
const historyRef = db.collection('tournament-history')

const NOT_STARTED = ['registration_open', 'seeding']
const NOT_FINISHED = [...NOT_STARTED, 'in_progress', 'paused']
const MAX_NAME_LENGTH = 48
const MAX_DESCRIPTION_LENGTH = 200
const MAX_GUEST_NAME_LENGTH = 32
const MAX_SHORT_TEXT_LENGTH = 64
const MAX_MOCK_PLAYERS = 64
const MAX_STREAMS = 4
const MAX_ACTIVE_TOURNAMENTS = 5
const MAX_CO_ORGANIZERS = 5
const DEFAULT_ELO = 1200

const viewCache = createCache()
const listCache = createCache()

const refuse = (message, status) => {
    throw new InvalidRequestError(message, status)
}

function tournamentRef(tournamentId) {
    if (typeof tournamentId !== 'string' || !/^[\w-]{1,64}$/.test(tournamentId)) refuse('Tournament not found', 404)
    return tournamentsRef.doc(tournamentId)
}

// ── What everyone may see ──────────────────────────────────────────────────────

const toMillis = (value) => (typeof value?.toMillis === 'function' ? value.toMillis() : value ?? null)

const toPublicTournament = (id, data) => ({
    id,
    name: data.name,
    description: data.description,
    country: data.country ?? null,
    gameName: data.gameName,
    format: data.format,
    organizerUid: data.organizerUid,
    coOrganizers: data.coOrganizers ?? [],
    unlisted: data.unlisted === true,
    isCheckInOpen: data.isCheckInOpen === true,
    maxParticipants: data.maxParticipants,
    bestOf: data.bestOf ?? 1,
    finalsBestOf: data.finalsBestOf ?? null,
    poolSize: data.poolSize ?? null,
    streams: data.streams ?? [],
    status: data.status,
    startDate: data.startDate ?? null,
    timezone: data.timezone ?? null,
    createdAt: toMillis(data.createdAt),
})

const toPublicRegistration = (data) => ({
    uid: data.uid,
    userName: data.userName,
    countryCode: data.countryCode,
    accountElo: data.accountElo,
    seed: data.seed ?? null,
    isMock: data.isMock === true,
    isGuest: data.isGuest === true,
    isDisqualified: data.isDisqualified === true,
    isCheckedIn: data.isCheckedIn === true,
    registeredAt: toMillis(data.registeredAt),
})

/** Players who were never given a seed come last, in the order they signed up. */
const inSeedOrder = (registrations) =>
    [...registrations].sort((a, b) => (a.seed ?? Infinity) - (b.seed ?? Infinity) || 0)

const getDisqualified = (registrations) => registrations.filter((r) => r.isDisqualified).map((r) => r.uid)

const signUpOrder = (ref) => ref.collection('registrations').orderBy('registeredAt', 'asc')

function getTournamentView(tournamentId) {
    const ref = tournamentRef(tournamentId)
    return viewCache.get(tournamentId, async () => {
        const [doc, registrations, matches] = await Promise.all([
            ref.get(),
            signUpOrder(ref).get(),
            ref.collection('matches').get(),
        ])
        if (!doc.exists) refuse('Tournament not found', 404)
        const signedUp = registrations.docs.map((d) => toPublicRegistration(d.data()))
        const accounts = signedUp.filter((r) => !r.isGuest && !r.isMock).map((r) => r.uid)
        // The tournament is worth showing without them.
        const looks = accounts.length ? await getPlayerLooks(accounts).catch(() => new Map()) : new Map()
        return {
            tournament: toPublicTournament(doc.id, doc.data()),
            registrations: inSeedOrder(signedUp).map((r) => ({ ...r, ...looks.get(r.uid) })),
            matches: matches.docs.map((d) => d.data()),
        }
    })
}

function listTournaments(limit, cursorId) {
    const pageSize = Math.min(Math.max(Math.floor(Number(limit)) || 25, 1), 50)
    const cursorRef = cursorId ? tournamentRef(cursorId) : null
    return listCache.get(`${pageSize}/${cursorId || ''}`, async () => {
        let last = cursorRef && (await cursorRef.get())
        if (last && !last.exists) refuse('Unknown page')
        const listed = []
        // Unlisted ones are left out here, so a page can take more than one read to fill.
        for (let hasMore = true; hasMore && listed.length < pageSize; ) {
            const query = tournamentsRef.orderBy('createdAt', 'desc').limit(pageSize)
            const { docs } = await (last ? query.startAfter(last) : query).get()
            listed.push(...docs.filter((doc) => doc.data().unlisted !== true))
            last = docs[docs.length - 1]
            hasMore = docs.length === pageSize
        }
        const shown = listed.slice(0, pageSize)
        return {
            tournaments: await Promise.all(shown.map(withPlayerCount)),
            nextCursor: shown.length === pageSize ? shown[shown.length - 1].id : null,
        }
    })
}

const withPlayerCount = async (doc) => ({
    ...toPublicTournament(doc.id, doc.data()),
    registrationCount: (await tournamentsRef.doc(doc.id).collection('registrations').count().get()).data().count,
})

/** The unlisted tournaments someone runs, which they could not find again otherwise. Newest first. */
async function listOwnUnlisted(uid) {
    const found = await Promise.all([
        tournamentsRef.where('organizerUid', '==', uid).get(),
        tournamentsRef.where('coOrganizerUids', 'array-contains', uid).get(),
    ])
    const docs = found.flatMap(({ docs }) => docs).filter((doc) => doc.data().unlisted === true)
    const tournaments = await Promise.all(docs.map(withPlayerCount))
    return { tournaments: tournaments.sort((a, b) => b.createdAt - a.createdAt) }
}

// ── Changes ────────────────────────────────────────────────────────────────────

function announceChange(tournamentId) {
    viewCache.delete(tournamentId)
    listCache.clear()
    void notifyTournamentChanged(tournamentId)
}

/** Bracket rules are plain errors, and are the organizer's to read. Anything else is a fault of ours. */
function followRules(work) {
    try {
        return work()
    } catch (error) {
        if (error.constructor === Error) throw new InvalidRequestError(error.message)
        throw error
    }
}

function writeDifferences(tx, collection, idOf, before, after) {
    if (!after) return
    const old = new Map(before.map((item) => [idOf(item), item]))
    for (const item of after) {
        const id = idOf(item)
        if (!isDeepStrictEqual(old.get(id), item)) tx.set(collection.doc(id), item)
        old.delete(id)
    }
    for (const id of old.keys()) tx.delete(collection.doc(id))
}

/**
 * Reads a tournament, lets `work` decide what changes, and saves all of it or nothing.
 * `work` returns any of: tournament (fields to update), registrations, matches (complete lists), placements, result,
 * moved ({ from, to } when one player took the place of another).
 */
async function changeTournament(tournamentId, work) {
    const ref = tournamentRef(tournamentId)
    const result = await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref)
        if (!doc.exists) refuse('Tournament not found', 404)
        const signedUp = (await tx.get(signUpOrder(ref))).docs.map((d) => d.data())
        const matches = (await tx.get(ref.collection('matches'))).docs.map((d) => d.data())
        const tournament = doc.data()
        const registrations = inSeedOrder(signedUp)

        const changes = followRules(() => work({ tournament, registrations, matches }))

        writeDifferences(tx, ref.collection('registrations'), (r) => r.uid, signedUp, changes.registrations)
        writeDifferences(tx, ref.collection('matches'), (m) => m.id, matches, changes.matches)
        if (changes.tournament) tx.update(ref, changes.tournament)
        if (changes.placements !== undefined) {
            writeHistory(tx, doc.id, tournament, registrations, changes.placements)
        }
        if (changes.moved && tournament.status === 'completed') {
            const { from, to } = changes.moved
            const placements = engine.getPlacements(changes.matches, getDisqualified(changes.registrations))
            writeHistory(tx, doc.id, tournament, [from], null)
            writeHistory(tx, doc.id, tournament, [to], placements)
        }
        return changes.result ?? { ok: true }
    })
    announceChange(tournamentId)
    return result
}

const isOwner = (tournament, uid) => tournament.organizerUid === uid
const canManage = (tournament, uid) => isOwner(tournament, uid) || !!tournament.coOrganizerUids?.includes(uid)

const changeIf = (isAllowed) => (tournamentId, uid, work) =>
    changeTournament(tournamentId, (state) => {
        if (!isAllowed(state.tournament, uid)) refuse('Only the organizer can do that', 403)
        return work(state)
    })
/** Co-organizers can do these too. */
const changeAsOrganizer = changeIf(canManage)
const changeAsOwner = changeIf(isOwner)

function requireStatus({ tournament }, allowed) {
    if (!allowed.includes(tournament.status)) {
        refuse(`Cannot do that while the tournament is ${tournament.status.replace('_', ' ')}`)
    }
}

/** No placements removes what was written when the tournament was completed. */
function writeHistory(tx, tournamentId, tournament, registrations, placements) {
    const entryRef = (uid) => historyRef.doc(uid).collection('entries').doc(tournamentId)
    const accounts = registrations.filter((r) => !r.isMock && !r.isGuest)
    for (const { uid } of accounts) {
        const placed = placements?.find((p) => p.uid === uid)
        if (!placements) tx.delete(entryRef(uid))
        else if (placed) {
            tx.set(entryRef(uid), {
                tournamentName: tournament.name,
                format: tournament.format,
                placement: placed.placement,
                note: placed.note || null,
                participantCount: placements.length,
                completedAt: tournament.completedAt ?? FieldValue.serverTimestamp(),
            })
        }
    }
}

const buildBracket = (tournament, registrations) =>
    engine.generateBracket(registrations.map(({ uid, userName }) => ({ uid, userName })), tournament.format, tournament.poolSize).matches

/** New players or seeds change a bracket that was already made but not started. */
const withPlayers = (tournament, registrations) => ({
    registrations,
    ...(tournament.status === 'seeding' && { matches: buildBracket(tournament, registrations) }),
})

const playerLimit = ({ maxParticipants, format }) => Math.min(maxParticipants ?? Infinity, engine.MAX_PLAYERS[format])

function requireRoom(tournament, registrations) {
    if (registrations.length >= playerLimit(tournament)) refuse('This tournament is full')
}

const makeRegistration = (player) => ({
    countryCode: '',
    accountElo: DEFAULT_ELO,
    seed: null,
    registeredAt: FieldValue.serverTimestamp(),
    ...player,
})

async function findAccount(uid) {
    if (typeof uid !== 'string' || !uid) refuse('User not found', 404)
    const snapshot = await usersRef.where('uid', '==', uid).limit(1).get()
    if (snapshot.empty) refuse('User not found', 404)
    const data = snapshot.docs[0].data()
    return {
        uid,
        userName: data.userName || 'Unknown player',
        countryCode: data.countryCode || '',
        accountElo: typeof data.accountElo === 'number' ? data.accountElo : DEFAULT_ELO,
    }
}

function cleanText(value, maxLength, label) {
    if (value == null) return ''
    if (typeof value !== 'string' || value.trim().length > maxLength) refuse(`${label} can be up to ${maxLength} characters`)
    return value.trim()
}

/** Checks only the details that were given. */
function cleanDetails(input) {
    const details = {}
    if (input.name !== undefined) {
        details.name = cleanText(input.name, MAX_NAME_LENGTH, 'The name')
        if (!details.name) refuse('A name is required')
    }
    if (input.description !== undefined) {
        details.description = cleanText(input.description, MAX_DESCRIPTION_LENGTH, 'The description')
    }
    if (input.country !== undefined) {
        if (input.country !== null && (typeof input.country !== 'string' || !/^[A-Z]{2}$/.test(input.country))) refuse('Unknown country')
        details.country = input.country
    }
    if (input.unlisted !== undefined) {
        if (typeof input.unlisted !== 'boolean') refuse('unlisted must be true or false')
        details.unlisted = input.unlisted
    }
    if (input.gameName !== undefined) details.gameName = cleanText(input.gameName, MAX_SHORT_TEXT_LENGTH, 'The game') || null
    if (input.timezone !== undefined) details.timezone = cleanText(input.timezone, MAX_SHORT_TEXT_LENGTH, 'The timezone') || null
    if (input.startDate !== undefined) {
        details.startDate = cleanText(input.startDate, MAX_SHORT_TEXT_LENGTH, 'The start date') || null
        if (details.startDate && Number.isNaN(Date.parse(details.startDate))) refuse('The start date is not a date')
    }
    if (input.maxParticipants !== undefined) {
        const max = input.maxParticipants || null
        if (max !== null && (!Number.isInteger(max) || max < 2 || max > 256)) refuse('The player limit must be from 2 to 256')
        details.maxParticipants = max
    }
    if (input.bestOf !== undefined) {
        if (!engine.BEST_OF.includes(input.bestOf)) refuse('Unknown match length')
        details.bestOf = input.bestOf
    }
    if (input.finalsBestOf !== undefined) {
        if (input.finalsBestOf !== null && !engine.BEST_OF.includes(input.finalsBestOf)) refuse('Unknown match length')
        details.finalsBestOf = input.finalsBestOf
    }
    if (input.poolSize !== undefined) {
        if (input.poolSize !== null && !engine.POOL_SIZES.includes(input.poolSize)) refuse('Unknown pool size')
        details.poolSize = input.poolSize
    }
    if (input.streams !== undefined) {
        if (!Array.isArray(input.streams) || input.streams.length > MAX_STREAMS) refuse(`There can be up to ${MAX_STREAMS} streams`)
        const links = input.streams.map(cleanStreamLink)
        if (links.includes(null)) refuse('Streams must be links to Twitch or YouTube')
        details.streams = [...new Set(links)]
    }
    return details
}

/** Makes the bracket again if there is one. Results would be lost, so it is too late once there are any. */
function changeFormat({ tournament, registrations, matches }, { format, poolSize }) {
    if (!Object.hasOwn(engine.MAX_PLAYERS, format)) refuse('Unknown format')
    if (!NOT_FINISHED.includes(tournament.status) || matches.some((m) => m.status === 'reported') || getDisqualified(registrations).length) {
        refuse('The bracket type and pools cannot be changed once results are in')
    }
    if (registrations.length > engine.MAX_PLAYERS[format]) refuse(`This format allows up to ${engine.MAX_PLAYERS[format]} players`)
    return matches.length ? { matches: buildBracket({ format, poolSize }, registrations) } : {}
}

const requireFutureStart = (startDate) => {
    if (startDate && Date.parse(startDate) < Date.now()) refuse('The start date must be in the future')
}

async function createTournament(input, organizerUid) {
    if (!Object.hasOwn(engine.MAX_PLAYERS, input.format)) refuse('Unknown format')
    const details = cleanDetails({ name: '', description: '', country: null, unlisted: false, gameName: '', maxParticipants: null, startDate: null, timezone: null, bestOf: 1, finalsBestOf: null, poolSize: null, streams: [], ...input })
    requireFutureStart(details.startDate)

    const ref = tournamentsRef.doc()
    const tournament = {
        ...details,
        format: input.format,
        organizerUid,
        coOrganizers: [],
        coOrganizerUids: [],
        isCheckInOpen: false,
        status: 'registration_open',
        createdAt: FieldValue.serverTimestamp(),
        startedAt: null,
        completedAt: null,
        cancelledAt: null,
    }
    // One transaction, so that several requests at once cannot get past the limit.
    await db.runTransaction(async (tx) => {
        const active = await tx.get(
            tournamentsRef.where('organizerUid', '==', organizerUid).where('status', 'in', NOT_FINISHED).limit(MAX_ACTIVE_TOURNAMENTS)
        )
        if (active.docs.length >= MAX_ACTIVE_TOURNAMENTS) {
            refuse(`You can have up to ${MAX_ACTIVE_TOURNAMENTS} tournaments at once. Finish, cancel or delete one first.`)
        }
        tx.set(ref, tournament)
    })
    listCache.clear()
    return { tournament: { ...toPublicTournament(ref.id, tournament), createdAt: Date.now() } }
}

const updateTournament = (tournamentId, input, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        const { tournament, registrations } = state
        const details = cleanDetails(input)
        if (details.maxParticipants && details.maxParticipants < registrations.length) {
            refuse('The player limit cannot be lower than the number of players')
        }
        if (tournament.status === 'registration_open' && details.startDate !== tournament.startDate) {
            requireFutureStart(details.startDate)
        }
        let remade = {}
        const format = input.format ?? tournament.format
        const oldPoolSize = tournament.poolSize ?? null
        const poolSize = details.poolSize === undefined ? oldPoolSize : details.poolSize
        if (format !== tournament.format || poolSize !== oldPoolSize) {
            remade = changeFormat(state, { format, poolSize })
            details.format = format
        }
        return Object.keys(details).length ? { tournament: details, ...remade } : {}
    })

async function register(tournamentId, uid) {
    const player = await findAccount(uid)
    return changeTournament(tournamentId, (state) => {
        const { tournament, registrations } = state
        requireStatus(state, ['registration_open'])
        if (registrations.some((r) => r.uid === uid)) refuse('Already registered')
        requireRoom(tournament, registrations)
        // Whoever signs up during check-in is clearly there.
        return { registrations: [...registrations, makeRegistration({ ...player, isCheckedIn: tournament.isCheckInOpen === true })] }
    })
}

const withdraw = (tournamentId, uid) =>
    changeTournament(tournamentId, ({ tournament, registrations }) => {
        if (tournament.status !== 'registration_open') {
            refuse('The bracket has been made, so ask the organizer to remove you')
        }
        return { registrations: registrations.filter((r) => r.uid !== uid) }
    })

function cleanPlayerName(name) {
    const cleaned = cleanText(name, MAX_GUEST_NAME_LENGTH, 'A player name').replace(/\p{C}/gu, '').trim()
    if (!cleaned) refuse('Enter a player name')
    return cleaned
}

function requireFreeName(others, userName) {
    const name = cleanPlayerName(userName)
    if (others.some((r) => r.userName.toLowerCase() === name.toLowerCase())) refuse(`${name} is already in this tournament`)
    return name
}

/** Only in this tournament. Their account keeps its name. */
const renamePlayer = (tournamentId, { uid, userName }, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, ({ registrations, matches }) => {
        if (!registrations.some((r) => r.uid === uid)) refuse('Player not found', 404)
        const name = requireFreeName(registrations.filter((r) => r.uid !== uid), userName)
        return {
            registrations: registrations.map((r) => (r.uid === uid ? { ...r, userName: name } : r)),
            matches: engine.replacePlayer(matches, uid, { uid, userName: name }),
        }
    })

/** `makePlayer` gets everyone else in the tournament. */
const replacePlayer = (tournamentId, uid, organizerUid, makePlayer) =>
    changeAsOrganizer(tournamentId, organizerUid, ({ registrations, matches }) => {
        const from = registrations.find((r) => r.uid === uid)
        if (!from) refuse('Player not found', 404)
        const others = registrations.filter((r) => r !== from)
        const player = makePlayer(others)
        if (others.some((r) => r.uid === player.uid)) refuse(`${player.userName} is already in this tournament`)
        const { seed, registeredAt, isDisqualified = false, isCheckedIn = false } = from
        const to = { ...makeRegistration(player), seed, registeredAt, isDisqualified, isCheckedIn }
        return {
            registrations: registrations.map((r) => (r === from ? to : r)),
            matches: engine.replacePlayer(matches, uid, player),
            moved: { from, to },
        }
    })

/** An account takes over everything a player has in the tournament. */
async function linkPlayer(tournamentId, { uid, accountUid }, organizerUid) {
    const account = await findAccount(accountUid)
    return replacePlayer(tournamentId, uid, organizerUid, () => account)
}

const unlinkPlayer = (tournamentId, { uid, userName, newUid }, organizerUid) =>
    replacePlayer(tournamentId, uid, organizerUid, (others) => {
        if (typeof newUid !== 'string' || !/^guest-[0-9a-f-]{36}$/.test(newUid)) refuse('newUid is not valid')
        return { uid: newUid, userName: requireFreeName(others, userName), isGuest: true }
    })

/** Adds an account when given a uid, or someone without one when given a name. */
async function addPlayer(tournamentId, { uid, name }, organizerUid) {
    const guestName = uid ? null : cleanPlayerName(name)
    const player = uid ? await findAccount(uid) : { uid: `guest-${randomUUID()}`, userName: guestName, isGuest: true }

    return changeAsOrganizer(tournamentId, organizerUid, (state) => {
        const { tournament, registrations } = state
        requireStatus(state, NOT_STARTED)
        const isSame = (r) => r.uid === player.uid || (player.isGuest && r.userName.toLowerCase() === guestName.toLowerCase())
        if (registrations.some(isSame)) refuse(`${player.userName} is already in this tournament`)
        requireRoom(tournament, registrations)
        return withPlayers(tournament, [...registrations, makeRegistration(player)])
    })
}

const addMockPlayers = (tournamentId, count, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        const { tournament, registrations } = state
        requireStatus(state, NOT_STARTED)
        requireRoom(tournament, registrations)
        const wanted = Math.min(Math.max(Math.floor(Number(count)) || 1, 1), MAX_MOCK_PLAYERS)
        const players = [...registrations]
        while (players.length < Math.min(registrations.length + wanted, playerLimit(tournament))) {
            const userName = `Mock Player ${players.length + 1}`
            players.push(makeRegistration({ uid: `mock-${randomUUID().slice(0, 8)}`, userName, isMock: true }))
        }
        return withPlayers(tournament, players)
    })

const removePlayer = (tournamentId, uid, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_STARTED)
        return withPlayers(state.tournament, state.registrations.filter((r) => r.uid !== uid))
    })

const setCheckIn = (tournamentId, open, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_STARTED)
        if (typeof open !== 'boolean') refuse('open must be true or false')
        return { tournament: { isCheckInOpen: open } }
    })

/** Players do this themselves. Organizers can do it for anyone, such as players without an account. */
const checkIn = (tournamentId, { uid, isCheckedIn }, ownUid) =>
    changeTournament(tournamentId, (state) => {
        const { tournament, registrations } = state
        if (uid !== ownUid && !canManage(tournament, ownUid)) refuse('Only the organizer can do that', 403)
        requireStatus(state, NOT_STARTED)
        if (!tournament.isCheckInOpen) refuse('Check-in is not open')
        if (typeof isCheckedIn !== 'boolean') refuse('isCheckedIn must be true or false')
        if (!registrations.some((r) => r.uid === uid)) refuse('Player not found', 404)
        return { registrations: registrations.map((r) => (r.uid === uid ? { ...r, isCheckedIn } : r)) }
    })

const isPresent = (registration) => registration.isCheckedIn === true || registration.isMock === true

const removeAbsent = (tournamentId, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_STARTED)
        if (!state.tournament.isCheckInOpen) refuse('Check-in is not open')
        const present = state.registrations.filter(isPresent)
        if (!present.length) refuse('Nobody has checked in yet')
        return withPlayers(state.tournament, present)
    })

async function addCoOrganizer(tournamentId, uid, organizerUid) {
    const { userName } = await findAccount(uid)
    return changeAsOwner(tournamentId, organizerUid, ({ tournament }) => {
        if (canManage(tournament, uid)) refuse(`${userName} already runs this tournament`)
        const { coOrganizers = [] } = tournament
        if (coOrganizers.length >= MAX_CO_ORGANIZERS) refuse(`There can be up to ${MAX_CO_ORGANIZERS} co-organizers`)
        return withCoOrganizers([...coOrganizers, { uid, userName }])
    })
}

/** Co-organizers can also take themselves off. */
const removeCoOrganizer = (tournamentId, uid, ownUid) =>
    changeTournament(tournamentId, ({ tournament }) => {
        if (!isOwner(tournament, ownUid) && uid !== ownUid) refuse('Only the organizer can do that', 403)
        return withCoOrganizers((tournament.coOrganizers ?? []).filter((c) => c.uid !== uid))
    })

/** The uids are kept by themselves too, because the database can only search those. */
const withCoOrganizers = (coOrganizers) => ({ tournament: { coOrganizers, coOrganizerUids: coOrganizers.map((c) => c.uid) } })

/** Best seed first. Players who joined since the organizer loaded the list go last. */
const setSeeds = (tournamentId, uids, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_STARTED)
        if (!Array.isArray(uids)) refuse('The seed order must be a list of players')
        const place = new Map(uids.map((uid, i) => [uid, i]))
        const seeded = [...state.registrations]
            .sort((a, b) => (place.get(a.uid) ?? uids.length) - (place.get(b.uid) ?? uids.length))
            .map((r, i) => ({ ...r, seed: i + 1 }))
        return withPlayers(state.tournament, seeded)
    })

const generateBracket = (tournamentId, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_STARTED)
        return { tournament: { status: 'seeding' }, matches: buildBracket(state.tournament, state.registrations) }
    })

const startTournament = (tournamentId, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_STARTED)
        return {
            tournament: { status: 'in_progress', isCheckInOpen: false, startedAt: FieldValue.serverTimestamp() },
            ...(state.tournament.status === 'registration_open' && {
                matches: buildBracket(state.tournament, state.registrations),
            }),
        }
    })

const setStatus = (tournamentId, organizerUid, from, fields) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, from)
        return { tournament: fields }
    })

const pauseTournament = (tournamentId, organizerUid) =>
    setStatus(tournamentId, organizerUid, ['in_progress'], { status: 'paused' })
const resumeTournament = (tournamentId, organizerUid) =>
    setStatus(tournamentId, organizerUid, ['paused'], { status: 'in_progress' })
const cancelTournament = (tournamentId, organizerUid) =>
    changeAsOwner(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_FINISHED)
        return { tournament: { status: 'cancelled', isCheckInOpen: false, cancelledAt: FieldValue.serverTimestamp() } }
    })

/** Placements of a finished tournament stay on the profiles of its players. */
async function deleteTournament(tournamentId, organizerUid) {
    const ref = tournamentRef(tournamentId)
    await db.runTransaction(async (tx) => {
        const doc = await tx.get(ref)
        if (!doc.exists) refuse('Tournament not found', 404)
        if (!isOwner(doc.data(), organizerUid)) refuse('Only the organizer can do that', 403)
        const parts = [await tx.get(ref.collection('registrations')), await tx.get(ref.collection('matches'))]
        for (const { docs } of parts) for (const part of docs) tx.delete(part.ref)
        tx.delete(ref)
    })
    announceChange(tournamentId)
    return { ok: true }
}

const assignSlot = (tournamentId, { matchId, slotNum, uid }, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, NOT_FINISHED)
        if (slotNum !== 1 && slotNum !== 2) refuse('slotNum must be 1 or 2')
        const player = uid ? state.registrations.find((r) => r.uid === uid) : null
        if (player === undefined) refuse('Player not found', 404)
        const canReport = state.tournament.status === 'in_progress'
        return { matches: engine.assignSlot(state.matches, matchId, slotNum, player, canReport, getDisqualified(state.registrations)).matches }
    })

/** Ends the tournament once everything is decided. */
const toChanges = ({ matches, completed, placements }) =>
    completed
        ? { matches, placements, tournament: { status: 'completed', completedAt: FieldValue.serverTimestamp() } }
        : { matches }

const withDisqualified = (registrations, uid, isDisqualified) =>
    registrations.map((r) => (r.uid === uid ? { ...r, isDisqualified } : r))

const disqualify = (tournamentId, uid, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, ['in_progress', 'paused'])
        const result = engine.disqualifyPlayer(state.matches, uid, getDisqualified(state.registrations))
        return { ...toChanges(result), registrations: withDisqualified(state.registrations, uid, true) }
    })

const bringBack = (tournamentId, uid, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, ['in_progress', 'paused', 'completed'])
        const { matches, completed, placements } = engine.bringBackPlayer(state.matches, uid, getDisqualified(state.registrations))
        const changes = { matches, registrations: withDisqualified(state.registrations, uid, false) }
        if (state.tournament.status !== 'completed') return changes
        if (completed) return { ...changes, placements }
        return { ...changes, placements: null, tournament: { status: 'in_progress', completedAt: null } }
    })

const reportMatch = (tournamentId, { matchId, winnerUid, score }, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, ['in_progress'])
        const match = state.matches.find((m) => m.id === matchId)
        const checked = match && engine.checkScore(match, winnerUid, score, engine.getBestOf(state.tournament, state.matches, match))
        return toChanges(engine.advanceMatch(state.matches, matchId, winnerUid, checked, getDisqualified(state.registrations)))
    })

const revertMatch = (tournamentId, matchId, organizerUid) =>
    changeAsOrganizer(tournamentId, organizerUid, (state) => {
        requireStatus(state, ['in_progress', 'paused', 'completed'])
        const { matches, wasFinal } = engine.revertMatch(state.matches, matchId, getDisqualified(state.registrations))
        if (!wasFinal || state.tournament.status !== 'completed') return { matches }
        return { matches, placements: null, tournament: { status: 'in_progress', completedAt: null } }
    })

async function getPlayerTournamentHistory(uid, limit = 10, cursorId = null) {
    const pageSize = Math.min(Number(limit) || 10, 50)
    let query = historyRef.doc(uid).collection('entries').orderBy('completedAt', 'desc').limit(pageSize)
    if (cursorId) {
        const cursorDoc = await historyRef.doc(uid).collection('entries').doc(cursorId).get()
        if (cursorDoc.exists) query = query.startAfter(cursorDoc)
    }
    const snapshot = await query.get()
    const entries = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }))
    const lastDoc = snapshot.docs[snapshot.docs.length - 1]
    return { entries, nextCursor: lastDoc ? lastDoc.id : null }
}

module.exports = {
    getTournamentView,
    listTournaments,
    listOwnUnlisted,
    setCheckIn,
    checkIn,
    removeAbsent,
    addCoOrganizer,
    removeCoOrganizer,
    createTournament,
    updateTournament,
    register,
    withdraw,
    addPlayer,
    addMockPlayers,
    renamePlayer,
    linkPlayer,
    unlinkPlayer,
    removePlayer,
    setSeeds,
    generateBracket,
    startTournament,
    pauseTournament,
    resumeTournament,
    cancelTournament,
    deleteTournament,
    assignSlot,
    reportMatch,
    revertMatch,
    disqualify,
    bringBack,
    getPlayerTournamentHistory,
}
