const ACCEPTED_CHALLENGE_TTL_MS = 60_000;

const offered = new Map<string, Set<string>>(); // challenger -> players they have challenged
const accepted = new Map<string, Map<string, number>>(); // challenger -> opponent -> accepted at

export function recordChallenge(challenger: string, opponent: string) {
    if (!offered.has(challenger)) offered.set(challenger, new Set());
    offered.get(challenger)!.add(opponent);
}

export function acceptChallenge(challenger: string, opponent: string) {
    if (!offered.get(challenger)?.delete(opponent)) return;
    if (!accepted.has(challenger)) accepted.set(challenger, new Map());
    accepted.get(challenger)!.set(opponent, Date.now());
}

function takeAccepted(challenger: string, opponent: string): boolean {
    const acceptedAt = accepted.get(challenger)?.get(opponent);
    accepted.get(challenger)?.delete(opponent);
    return acceptedAt !== undefined && Date.now() - acceptedAt <= ACCEPTED_CHALLENGE_TTL_MS;
}

/** True once per accepted challenge between these two players, whichever of them sent it. */
export function consumeAcceptedChallenge(playerA: string, playerB: string): boolean {
    return takeAccepted(playerA, playerB) || takeAccepted(playerB, playerA);
}

export function clearChallengesBetween(playerA: string, playerB: string) {
    for (const [challenger, opponent] of [[playerA, playerB], [playerB, playerA]]) {
        offered.get(challenger)?.delete(opponent);
        accepted.get(challenger)?.delete(opponent);
    }
}

export function clearChallengesFor(uid: string) {
    offered.delete(uid);
    accepted.delete(uid);
    for (const opponents of offered.values()) opponents.delete(uid);
    for (const opponents of accepted.values()) opponents.delete(uid);
}
