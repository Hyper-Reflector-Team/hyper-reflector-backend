// Shows how much of the relay's monthly data is used: npm run relay:usage
const { getBudget } = require('./relay-budget')
const { readKey } = require('./relay-login')

const inMB = (bytes) => `${(bytes / 1e6).toLocaleString('en-US', { maximumFractionDigits: 1 })} MB`

async function main() {
    const { used, limit, isTesting, playerLimit, players } = await getBudget(readKey())
    console.log(`Cloudflare relay: ${inMB(used)} of ${inMB(limit)} used this month${isTesting ? ' (test limit)' : ''}`)
    const amounts = [...players.values()]
    const blocked = amounts.filter((bytes) => bytes >= playerLimit).length
    console.log(`Most by one player today: ${inMB(Math.max(0, ...amounts))} of ${inMB(playerLimit)}, ${blocked} over the limit`)
}

if (require.main === module) {
    main().catch((err) => {
        console.error(err.message)
        process.exitCode = 1
    })
}
