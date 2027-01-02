const assert = require('assert')
const engine = require('../express-server/tournamentEngine')

const players = (count) => Array.from({ length: count }, (_, i) => ({ uid: `p${i + 1}`, userName: `P${i + 1}` }))
const find = (matches, id) => matches.find((m) => m.id === id)
const pick = (list) => list[Math.floor(Math.random() * list.length)]
const uidsIn = (match) => [match.slot1?.uid, match.slot2?.uid].filter(Boolean)
const firstRound = (matches) => matches.filter((m) => m.bracketType === 'winners' && m.round === 1)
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
    'pools of every size play to the end, place everyone once and can be undone'() {
        const rounds = (matches, type) => matches.filter((m) => m.pool == null && m.bracketType === type)
        for (const [count, size] of [[9, 8], [17, 8], [33, 8], [64, 16], [100, 16], [129, 32], [256, 8], [256, 32]]) {
            for (const format of ['single-elim', 'double-elim']) {
                const start = engine.generateBracket(players(count), format, size).matches
                const pools = engine.getPoolCount(count, format, size)
                assert.strictEqual(new Set(start.map((m) => m.id)).size, start.length)
                for (let pool = 0; pool < pools; pool++) {
                    const members = new Set(start.filter((m) => m.pool === pool).flatMap(uidsIn))
                    assert([Math.floor(count / pools), Math.ceil(count / pools)].includes(members.size), `${members.size} in a pool of ${size}`)
                    assert([...members].some((uid) => Number(uid.slice(1)) <= pools), 'a pool without a top seed')
                    assert.strictEqual(start.filter((m) => m.pool === pool && !start.find((n) => n.id === m.nextMatchId && n.pool === pool)).length, format === 'double-elim' ? 2 : 1)
                }
                const { matches, placements } = playOut(start, (before, matchId, result) => {
                    if (count > 40) return
                    assert.deepStrictEqual(engine.revertMatch(result.matches, matchId).matches, before)
                })
                assert.strictEqual(new Set(placements.map((p) => p.uid)).size, count)
                assert.strictEqual(placements.length, count)
                const played = matches.filter((m) => m.status === 'reported')
                const losses = (uid) => played.filter((m) => m.loserUid === uid).length
                for (const { uid } of placements.slice(1)) assert.strictEqual(losses(uid), format === 'double-elim' ? 2 : 1)
                for (const m of played) assert.strictEqual(uidsIn(m).length, 2)
                if (format === 'double-elim') {
                    for (const m of rounds(start, 'winners').filter((m) => m.round === 1)) {
                        for (const uid of uidsIn(find(matches, m.id))) assert(!played.some((p) => p.pool != null && p.loserUid === uid))
                    }
                    for (const id of ['l-r1-m1']) for (const uid of uidsIn(find(matches, id))) assert.strictEqual(played.filter((p) => p.pool != null && p.loserUid === uid).length, 1)
                }
                assert(placements.some((p) => /^Eliminated in pool [A-Z]+$/.test(p.note)))
            }
        }
    },
    'one bracket is used when everyone fits in a pool, and finals length leaves pools alone'() {
        for (const [count, format, size] of [[8, 'single-elim', 8], [32, 'double-elim', 32], [12, 'round-robin', 8]]) {
            assert.deepStrictEqual(engine.generateBracket(players(count), format, size), engine.generateBracket(players(count), format))
        }
        const { matches } = engine.generateBracket(players(32), 'double-elim', 8)
        const long = matches.filter((m) => engine.getBestOf({ bestOf: 3, finalsBestOf: 5 }, matches, m) === 5)
        assert.deepStrictEqual(long.map((m) => m.id).sort(), ['gf1', 'l-r4-m1', 'w-r2-m1'])
        assert.deepStrictEqual([0, 25, 26, 31].map(engine.poolName), ['A', 'Z', 'AA', 'AF'])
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
    'anyone still in can be moved anywhere, and the bracket still works out'() {
        for (const format of ['single-elim', 'double-elim']) {
            for (let count = 3; count <= 20; count++) {
                for (let run = 0; run < 12; run++) {
                    let { matches } = engine.generateBracket(players(count), format, count > 14 ? 8 : null)
                    for (let step = 0; step < 40; step++) {
                        const before = structuredClone(matches)
                        const match = pick(matches)
                        try {
                            const slotNum = pick([1, 2])
                            const player = pick(players(count))
                            matches = engine.assignSlot(matches, match.id, slotNum, player).matches
                            assert.strictEqual(find(matches, match.id)[`slot${slotNum}`].uid, player.uid)
                        } catch (error) {
                            if (error.constructor !== Error) throw error
                        }
                        const ready = matches.filter((m) => m.status === 'ready')
                        if (step % 4 === 0 && ready.length > 1) {
                            const next = pick(ready)
                            const result = engine.advanceMatch(matches, next.id, pick(uidsIn(next)))
                            if (result.completed) break
                            assert.deepStrictEqual(engine.revertMatch(result.matches, next.id).matches, matches)
                            matches = result.matches
                        }
                        const waiting = matches.filter((m) => m.status === 'ready' || m.status === 'pending').flatMap(uidsIn)
                        assert.strictEqual(new Set(waiting).size, waiting.length, 'a player is in two places')
                        const played = (list) => list.filter((m) => m.status === 'reported')
                        for (const m of played(before)) assert.deepStrictEqual(find(matches, m.id), m)
                    }
                    assert.strictEqual(playOut(matches).placements.length, count)
                }
            }
        }
    },
    'dropping on a player swaps them, also in later rounds and after playing'() {
        let { matches } = engine.generateBracket(players(5), 'single-elim')
        const drop = (uid, matchId, slotNum) => (matches = engine.assignSlot(matches, matchId, slotNum, { uid, userName: uid }).matches)
        drop('p5', 'w-r1-m1', 1)
        assert.deepStrictEqual([find(matches, 'w-r1-m1').winnerUid, find(matches, 'w-r2-m1').slot1.uid], ['p5', 'p5'])
        matches = engine.advanceMatch(matches, 'w-r1-m2', 'p1').matches
        drop('p1', 'w-r2-m2', 1)
        assert.deepStrictEqual([find(matches, 'w-r2-m1').slot2.uid, find(matches, 'w-r2-m2').slot1.uid], ['p2', 'p1'])
        assert.strictEqual(find(matches, 'w-r1-m2').winnerUid, 'p1')
        assert.throws(() => engine.revertMatch(matches, 'w-r1-m2'), /move them back first/)
        drop('p1', 'w-r2-m1', 2)
        engine.revertMatch(matches, 'w-r1-m2')
        assert.throws(() => drop('p4', 'w-r2-m1', 1), /already out/)
        assert.throws(() => drop('p2', 'w-r1-m2', 1), /already been played/)
        assert.throws(() => drop('p1', 'w-r1-m1', 1), /cannot go back/)
    },
    'dropping on a place ahead records the results that lead there'() {
        let { matches } = engine.generateBracket(players(4), 'double-elim')
        const drop = (n, matchId, slotNum, canReport) =>
            (matches = engine.assignSlot(matches, matchId, slotNum, players(4)[n - 1], canReport).matches)
        assert.throws(() => drop(1, 'w-r2-m1', 1, false), /in progress/)
        assert.throws(() => drop(1, 'w-r2-m1', 2), /cannot get to that place/)
        assert.throws(() => drop(1, 'gf1', 1), /no opponent yet/)
        drop(4, 'l-r1-m1', 1)
        assert.deepStrictEqual([find(matches, 'w-r1-m1').winnerUid, find(matches, 'w-r2-m1').slot1.uid], ['p1', 'p1'])
        drop(3, 'w-r2-m1', 2)
        assert.strictEqual(find(matches, 'l-r1-m1').slot2.uid, 'p2')
        drop(3, 'gf1', 1)
        assert.strictEqual(find(matches, 'l-r2-m1').slot2.uid, 'p1')
    },
    'dropping on a bye takes that place'() {
        const start = engine.generateBracket(players(5), 'double-elim').matches
        const { matches } = engine.assignSlot(start, 'w-r1-m1', 2, players(5)[4])
        assert.deepStrictEqual(uidsIn(find(matches, 'w-r1-m1')), ['p1', 'p5'])
        assert.deepStrictEqual([find(matches, 'w-r1-m1').status, find(matches, 'w-r2-m1').slot1], ['ready', null])
        assert.strictEqual(find(matches, 'w-r2-m1').slot2.uid, 'p4')
    },
    'a player who was moved ahead cannot also take a bye'() {
        let { matches } = engine.generateBracket(players(5), 'single-elim')
        matches = engine.advanceMatch(matches, 'w-r2-m2', 'p2').matches
        matches = engine.assignSlot(matches, 'w-r3-m1', 2, players(5)[4]).matches
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m1', 2, players(5)[4]), /was moved ahead/)
    },
    'a first round place can be emptied, and filled again'() {
        for (const format of ['single-elim', 'double-elim']) {
            const start = engine.generateBracket(players(4), format).matches
            const { matches } = engine.assignSlot(start, 'w-r1-m1', 1, null)
            assert.strictEqual(find(matches, 'w-r2-m1').slot1.uid, 'p4')
            assert.throws(() => engine.assignSlot(matches, 'w-r1-m1', 2, null), /at least one player/)
            assert.strictEqual(playOut(matches).placements.length, 3)
            assert.deepStrictEqual(engine.assignSlot(matches, 'w-r1-m1', 1, players(4)[0]).matches, start)
        }
        const two = engine.generateBracket(players(2), 'single-elim').matches
        assert.throws(() => engine.assignSlot(two, 'w-r1-m1', 1, null), /at least 2 players/)
    },
    'round robin players cannot be moved'() {
        const { matches } = engine.generateBracket(players(4), 'round-robin')
        assert.throws(() => engine.assignSlot(matches, 'rr-r1-m1', 1, players(4)[3]), /round robin/)
    },
    'disqualified players lose whatever they have left, and can be brought back'() {
        const isOver = (matches, uid) => !matches.some((m) => uidsIn(m).includes(uid) && ['ready', 'pending'].includes(m.status))
        // Which of two disqualified players goes on makes no difference to anyone, so it may change.
        const sameFor = (out, a, b) => {
            if (![a, b].some((list) => list.some((m) => m.forfeit && out.includes(m.winnerUid)))) assert.deepStrictEqual(a, b)
        }
        const play = (start, count) => {
            let matches = start
            let out = []
            for (let step = 0; ; step++) {
                const left = players(count).map((p) => p.uid).filter((uid) => !out.includes(uid) && !isOver(matches, uid))
                if (left.length > 1 && Math.random() < 0.3) {
                    const uid = pick(left)
                    const before = matches
                    const result = engine.disqualifyPlayer(matches, uid, out)
                    assert.deepStrictEqual(before, matches)
                    const undone = engine.bringBackPlayer(result.matches, uid, [...out, uid])
                    sameFor([...out, uid], undone.matches, matches)
                    assert.strictEqual(undone.completed, false)
                    matches = result.matches
                    out = [...out, uid]
                    if (result.completed) return { ...result, out }
                } else {
                    const next = pick(matches.filter((m) => m.status === 'ready'))
                    assert(next, 'stuck')
                    assert(!uidsIn(next).some((uid) => out.includes(uid)))
                    const result = engine.advanceMatch(matches, next.id, pick(uidsIn(next)), null, out)
                    if (Math.random() < 0.3) {
                        sameFor(out, engine.revertMatch(result.matches, next.id, out).matches, matches)
                    }
                    matches = result.matches
                    if (result.completed) return { ...result, out }
                }
                assert(step < 2000)
            }
        }
        const check = (start, format, count) => {
            const { matches, placements, out } = play(start, count)
            assert.strictEqual(placements.length, count)
            assert(matches.every((m) => m.status === 'reported' || m.status === 'bye'))
            for (const { uid, placement, note } of placements) {
                if (out.includes(uid)) assert.deepStrictEqual([placement, note], [null, 'Disqualified'])
            }
            assert(!out.includes(placements.find((p) => p.placement === 1).uid))
            for (const m of matches.filter((x) => x.forfeit)) assert(out.includes(m.loserUid) && m.score === null)
        }
        forEverySize(check, 15)
        for (const format of ['single-elim', 'double-elim']) {
            for (const count of [17, 40, 64]) {
                for (let i = 0; i < 10; i++) check(engine.generateBracket(players(count), format, 8).matches, format, count)
            }
        }
    },
    'a disqualification cannot be undone once an opponent who got through has played on'() {
        const start = engine.generateBracket(players(4), 'single-elim').matches
        const [first, second] = firstRound(start)
        const gone = first.slot2.uid
        let { matches } = engine.disqualifyPlayer(start, gone, [])
        assert.strictEqual(find(matches, first.id).winnerUid, first.slot1.uid)
        assert.throws(() => engine.revertMatch(matches, first.id, [gone]), /bring them back/)
        assert.throws(() => engine.disqualifyPlayer(matches, gone, [gone]), /already out/)
        assert.throws(() => engine.bringBackPlayer(matches, first.slot1.uid, [gone]), /was not disqualified/)
        assert.throws(() => engine.assignSlot(matches, second.id, 1, { uid: gone, userName: 'x' }, true, [gone]), /cannot be moved/)
        matches = engine.advanceMatch(matches, second.id, second.slot1.uid, null, [gone]).matches
        matches = engine.advanceMatch(matches, 'w-r2-m1', second.slot1.uid, null, [gone]).matches
        assert.throws(() => engine.bringBackPlayer(matches, gone, [gone]), /undo that result first/)
    },
    'losing the grand final by disqualification does not lead to a second set'() {
        let { matches } = engine.generateBracket(players(4), 'double-elim')
        while (find(matches, 'gf1').status !== 'ready') {
            const next = matches.find((m) => m.status === 'ready')
            matches = engine.advanceMatch(matches, next.id, next.slot1.uid).matches
        }
        const { slot1, slot2 } = find(matches, 'gf1')
        const result = engine.disqualifyPlayer(matches, slot1.uid, [])
        assert.strictEqual(result.completed, true)
        assert.strictEqual(find(result.matches, 'gf2'), undefined)
        assert.deepStrictEqual(result.placements[0], { uid: slot2.uid, placement: 1 })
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
