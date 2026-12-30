const MOCK_PLAYER = { uid: 'mock-opponent', userName: 'Mock Opponent' }
// Accounts whose matches against mock players are saved, so the server can be tested end to end.
const TEST_ACCOUNTS = new Set(['LcPLpfKXB0ON0UoIP9esWe73UJu2'])

const isTestAccount = (uid) => TEST_ACCOUNTS.has(uid)

module.exports = { MOCK_PLAYER, isTestAccount }
