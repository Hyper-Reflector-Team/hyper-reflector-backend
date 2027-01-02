const MOCK_PLAYER = { uid: 'mock-opponent', userName: 'Mock Opponent', accountElo: 1625 }
// Accounts whose matches against mock players are saved, so the server can be tested end to end.
const TEST_ACCOUNT = 'LcPLpfKXB0ON0UoIP9esWe73UJu2'
const TEST_ACCOUNTS = new Set([TEST_ACCOUNT])

const isTestAccount = (uid) => TEST_ACCOUNTS.has(uid)

module.exports = { MOCK_PLAYER, TEST_ACCOUNT, isTestAccount }
