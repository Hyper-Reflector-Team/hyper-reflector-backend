const assert = require('assert')
const engine = require('../express-server/tournamentEngine')

const players = (count) => Array.from({ length: count }, (_, i) => ({ uid: `p${i + 1}`, userName: `P${i + 1}` }))
const find = (matches, id) => matches.find((m) => m.id === id)
const pick = (list) => list[Math.floor(Math.random() * list.length)]
const uidsIn = (match) => [match.slot1?.uid, match.slot2?.uid].filter(Boolean)
const firstRound = (matches) => matches.filter((m) => m.bracketType === 'winners' && m.round === 1)
const firstRoundUids = (matches) => firstRound(matches).flatMap(uidsIn).sort()
const everySize = { 'single-elim': [2, 33], 'double-elim': [3, 33], 'round-robin': [2, 12] }

function playOut(matches, onReport = () => {}) {
    for (;;) {
        const next = pick(matches.filter((m) => m.status === 'ready'))
        assert(next, `stuck on ${matches.filter((m) => m.status === 'pending').map((m) => m.id)}`)
        const result = engine.advanceMatch(matches, next.id, pick(uidsIn(next)))
        onReport(matches, next.id, result)
        matches = result.matches
        if (result.completed) return result
    }
}

function forEverySize(run, repeats = 10) {
    for (const [format, [from, to]] of Object.entries(everySize)) {
        for (let count = from; count <= to; count++) {
            for (let i = 0; i < repeats; i++) run(engine.generateBracket(players(count), format).matches, format, count)
        }
    }
}

const tests = {
    'every format and size plays to the end and places everyone once'() {
        forEverySize((start, format, count) => {
            const { matches, placements } = playOut(start)
            assert.strictEqual(new Set(placements.map((p) => p.uid)).size, count)
            assert.strictEqual(placements.length, count)
            assert(matches.every((m) => m.status !== 'ready' && m.status !== 'pending'))
            const played = matches.filter((m) => m.status === 'reported')
            const losses = (uid) => played.filter((m) => m.loserUid === uid).length
            const champion = placements[0].uid
            if (format === 'single-elim') assert.strictEqual(played.length, count - 1)
            if (format === 'double-elim') {
                assert(losses(champion) <= 1)
                for (const { uid } of players(count)) if (uid !== champion) assert.strictEqual(losses(uid), 2)
            }
        })
    },
    'undoing any result that can be undone restores the bracket exactly'() {
        forEverySize((start) => {
            playOut(start, (before, matchId, result) => {
                const reverted = engine.revertMatch(result.matches, matchId)
                assert.deepStrictEqual(reverted.matches, before)
                assert.strictEqual(reverted.wasFinal, result.completed)
            })
        }, 3)
    },
    'a result cannot be undone once the next match is played'() {
        const { matches } = playOut(engine.generateBracket(players(4), 'double-elim').matches)
        assert.throws(() => engine.revertMatch(matches, 'w-r1-m1'), /already been played/)
        assert.throws(() => engine.revertMatch(matches, 'l-r1-m1'), /already been played/)
    },
    'the top seeds get the byes and can only meet late'() {
        for (const format of ['single-elim', 'double-elim']) {
            const { matches } = engine.generateBracket(players(6), format)
            const byes = firstRound(matches).filter((m) => m.status === 'bye')
            assert.deepStrictEqual(byes.map((m) => m.winnerUid).sort(), ['p1', 'p2'])
            assert.deepStrictEqual(firstRound(matches).map((m) => uidsIn(m).sort()), [['p1'], ['p4', 'p5'], ['p2'], ['p3', 'p6']])
        }
    },
    'losers do not meet the player who just beat them straight away'() {
        let { matches } = engine.generateBracket(players(8), 'double-elim')
        for (const id of ['w-r1-m1', 'w-r1-m2', 'w-r1-m3', 'w-r1-m4', 'w-r2-m1', 'w-r2-m2', 'l-r1-m1', 'l-r1-m2']) {
            matches = engine.advanceMatch(matches, id, find(matches, id).slot1.uid).matches
        }
        const beaten = matches.filter((m) => m.status === 'reported').map((m) => uidsIn(m).sort().join())
        for (const id of ['l-r2-m1', 'l-r2-m2']) assert(!beaten.includes(uidsIn(find(matches, id)).sort().join()))
    },
    'round robin pairs everyone once, and nobody plays twice in a round'() {
        for (let count = 2; count <= 24; count++) {
            const { matches } = engine.generateBracket(players(count), 'round-robin')
            assert.strictEqual(new Set(matches.map((m) => uidsIn(m).sort().join())).size, (count * (count - 1)) / 2)
            assert.strictEqual(new Set(matches.map((m) => m.id)).size, matches.length)
            const rounds = new Set(matches.map((m) => m.round))
            for (const round of rounds) {
                const uids = matches.filter((m) => m.round === round).flatMap(uidsIn)
                assert.strictEqual(new Set(uids).size, uids.length)
            }
        }
    },
    'standings rank by wins, then by the match between level players, and otherwise tie'() {
        const table = (count, results) => {
            let { matches } = engine.generateBracket(players(count), 'round-robin')
            for (const [winner, loser] of results) {
                const match = matches.find((m) => uidsIn(m).includes(winner) && uidsIn(m).includes(loser))
                matches = engine.advanceMatch(matches, match.id, winner).matches
            }
            return engine.getStandings(matches).map((row) => [row.uid, row.wins, row.losses, row.rank])
        }
        assert.deepStrictEqual(table(4, [['p1', 'p3'], ['p1', 'p4'], ['p2', 'p1'], ['p3', 'p2'], ['p2', 'p4'], ['p4', 'p3']]), [
            ['p2', 2, 1, 1], ['p1', 2, 1, 2], ['p4', 1, 2, 3], ['p3', 1, 2, 4],
        ])
        assert.deepStrictEqual(table(3, [['p1', 'p2'], ['p2', 'p3'], ['p3', 'p1']]).map((row) => row[3]), [1, 1, 1])
        assert.deepStrictEqual(table(3, []).map((row) => row[3]), [1, 1, 1])
    },
    'too few or too many players'() {
        for (const [format, few, many] of [['single-elim', 1, 257], ['double-elim', 2, 257], ['round-robin', 1, 25]]) {
            assert.throws(() => engine.generateBracket(players(few), format), /at least/)
            assert.throws(() => engine.generateBracket(players(many), format), /up to/)
        }
        assert.throws(() => engine.generateBracket(players(4), 'swiss'), /Unknown format/)
    },
    'players can be swapped until they play, including those with a bye'() {
        for (const format of ['single-elim', 'double-elim']) {
            for (let count = 3; count <= 17; count++) {
                let { matches } = engine.generateBracket(players(count), format)
                const before = matches
                for (let i = 0; i < 6; i++) {
                    const [a, b] = [pick(players(count)).uid, pick(players(count)).uid]
                    const place = firstRound(matches).findIndex((m) => uidsIn(m).includes(a))
                    matches = engine.swapPlayers(matches, a, b).matches
                    assert(uidsIn(firstRound(matches)[place]).includes(b))
                    assert.deepStrictEqual(firstRoundUids(matches), firstRoundUids(before))
                }
                playOut(matches)
            }
        }
        const { matches } = engine.generateBracket(players(5), 'single-elim')
        const swapped = engine.swapPlayers(matches, 'p1', 'p5').matches
        assert.strictEqual(find(swapped, 'w-r1-m1').winnerUid, 'p5')
        assert.strictEqual(find(swapped, 'w-r2-m1').slot1.uid, 'p5')
        const played = engine.advanceMatch(swapped, 'w-r1-m2', 'p1').matches
        assert.throws(() => engine.swapPlayers(played, 'p1', 'p2'), /already played/)
        assert.throws(() => engine.swapPlayers(played, 'p2', 'p4'), /already played/)
        assert.throws(() => engine.swapPlayers(played, 'p2', 'nobody'), /in the bracket/)
        assert.throws(() => engine.swapPlayers(played, 'p2', null), /in the bracket/)
        engine.swapPlayers(played, 'p2', 'p5')
    },
    'assigning a seeded player swaps the two slots'() {
        for (const format of ['single-elim', 'double-elim']) {
            for (const count of [6, 8]) {
                for (let run = 0; run < 50; run++) {
                    let { matches } = engine.generateBracket(players(count), format)
                    for (let swap = 0; swap < 5; swap++) {
                        const match = pick(firstRound(matches))
                        const slotNum = pick([1, 2].filter((n) => match[`slot${n}`].uid))
                        const player = pick(players(count))
                        matches = engine.assignSlot(matches, match.id, slotNum, player).matches
                        assert.strictEqual(find(matches, match.id)[`slot${slotNum}`].uid, player.uid)
                        assert.deepStrictEqual(firstRoundUids(matches), players(count).map((p) => p.uid).sort())
                    }
                    playOut(matches)
                }
            }
        }
    },
    'only single elimination slots can be emptied, one per match'() {
        const double = engine.generateBracket(players(4), 'double-elim').matches
        assert.throws(() => engine.assignSlot(double, 'w-r1-m1', 1, null), /cannot be left empty/)
        const start = engine.generateBracket(players(4), 'single-elim').matches
        const { matches } = engine.assignSlot(start, 'w-r1-m1', 1, null)
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m1', 2, null), /at least one player/)
        assert.strictEqual(playOut(matches).placements.length, 3)
        const removed = players(4).find((p) => !firstRoundUids(matches).includes(p.uid))
        assert.strictEqual(playOut(engine.assignSlot(matches, 'w-r1-m1', 1, removed).matches).placements.length, 4)
    },
    'players who have already played cannot be reassigned'() {
        const start = engine.generateBracket(players(4), 'single-elim').matches
        const played = find(start, 'w-r1-m1').slot1
        const { matches } = engine.advanceMatch(start, 'w-r1-m1', played.uid)
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m2', 1, played), /already played/)
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m1', 1, { uid: 'new', userName: 'New' }), /no longer be changed/)
        assert.throws(() => engine.assignSlot(matches, 'w-r2-m1', 1, played), /first round/)
        const roundRobin = engine.generateBracket(players(4), 'round-robin').matches
        assert.throws(() => engine.assignSlot(roundRobin, 'rr-r1-m1', 1, played), /first round/)
    },
}

let failures = 0
for (const [name, run] of Object.entries(tests)) {
    try {
        run()
        console.log(`PASS  ${name}`)
    } catch (error) {
        failures++
        console.log(`FAIL  ${name}\n      ${error.stack}`)
    }
}
process.exit(failures ? 1 : 0)
