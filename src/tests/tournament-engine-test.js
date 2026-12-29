const assert = require('assert')
const engine = require('../express-server/tournamentEngine')

const players = (count) => Array.from({ length: count }, (_, i) => ({ uid: `p${i + 1}`, userName: `P${i + 1}` }))
const find = (matches, id) => matches.find((m) => m.id === id)
const firstRoundUids = (matches) =>
    matches
        .filter((m) => m.bracketType === 'winners' && m.round === 1)
        .flatMap((m) => [m.slot1.uid, m.slot2.uid])
        .filter(Boolean)
        .sort()

function playOut(matches, count) {
    for (;;) {
        const next = matches.find((m) => m.status === 'ready')
        assert(next, `stuck on ${matches.filter((m) => m.status === 'pending').map((m) => m.id)}`)
        const choices = [next.slot1.uid, next.slot2.uid].filter(Boolean)
        const result = engine.advanceMatch(matches, next.id, choices[Math.floor(Math.random() * choices.length)])
        matches = result.matches
        if (result.completed) return assert.strictEqual(result.placements.length, count)
    }
}

const tests = {
    'every bracket size plays to the end'() {
        for (let count = 2; count <= 33; count++) {
            for (let run = 0; run < 20; run++) playOut(engine.generateBracket(players(count), 'single-elim').matches, count)
        }
        for (const count of [4, 8, 16, 32]) {
            for (let run = 0; run < 20; run++) playOut(engine.generateBracket(players(count), 'double-elim').matches, count)
        }
    },
    'double elimination needs 4 players'() {
        assert.throws(() => engine.generateBracket(players(2), 'double-elim'), /at least 4/)
        assert.throws(() => engine.generateBracket(players(3), 'double-elim'), /at least 4/)
    },
    'assigning a seeded player swaps the two slots'() {
        for (const format of ['single-elim', 'double-elim']) {
            for (let run = 0; run < 50; run++) {
                let { matches } = engine.generateBracket(players(8), format)
                for (let swap = 0; swap < 5; swap++) {
                    const matchId = `w-r1-m${1 + Math.floor(Math.random() * 4)}`
                    const slotNum = 1 + Math.floor(Math.random() * 2)
                    const player = players(8)[Math.floor(Math.random() * 8)]
                    matches = engine.assignSlot(matches, matchId, slotNum, player).matches
                    assert.strictEqual(find(matches, matchId)[`slot${slotNum}`].uid, player.uid)
                    assert.deepStrictEqual(firstRoundUids(matches), players(8).map((p) => p.uid).sort())
                }
                playOut(matches, 8)
            }
        }
    },
    'double elimination slots cannot be emptied'() {
        const { matches } = engine.generateBracket(players(4), 'double-elim')
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m1', 1, null), /cannot be left empty/)
    },
    'single elimination allows one empty slot per match'() {
        const start = engine.generateBracket(players(4), 'single-elim').matches
        const { matches } = engine.assignSlot(start, 'w-r1-m1', 1, null)
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m1', 2, null), /at least one player/)
        playOut(matches, 3)
        const removed = players(4).find((p) => !firstRoundUids(matches).includes(p.uid))
        playOut(engine.assignSlot(matches, 'w-r1-m1', 1, removed).matches, 4)
    },
    'players who have already played cannot be moved'() {
        const start = engine.generateBracket(players(4), 'single-elim').matches
        const played = find(start, 'w-r1-m1').slot1
        const { matches } = engine.advanceMatch(start, 'w-r1-m1', played.uid)
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m2', 1, played), /already played/)
        assert.throws(() => engine.assignSlot(matches, 'w-r1-m1', 1, played), /already been played/)
        assert.throws(() => engine.assignSlot(matches, 'w-r2-m1', 1, played), /round-1/)
    },
}

let failures = 0
for (const [name, run] of Object.entries(tests)) {
    try {
        run()
        console.log(`PASS  ${name}`)
    } catch (error) {
        failures++
        console.log(`FAIL  ${name}\n      ${error.message}`)
    }
}
process.exit(failures ? 1 : 0)
