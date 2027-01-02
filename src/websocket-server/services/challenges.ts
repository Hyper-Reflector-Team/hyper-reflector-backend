import { CHALLENGE_TTL_MS } from '../config';

type Challenge = { challenger: string; opponent: string; isAccepted: boolean; expiry: NodeJS.Timeout };
type OverReason = 'expired' | 'left';
type OnOver = (uid: string, otherUid: string, reason: OverReason) => void;

const challenges = new Map<string, Challenge>();
let onOver: OnOver = () => {};

const keyOf = (challenger: string, opponent: string) => JSON.stringify([challenger, opponent]);

/** Called for each player who still waits for something when a challenge ends without an answer or a match. */
export function onChallengeOver(handler: OnOver) {
    onOver = handler;
}

function remove(challenger: string, opponent: string): Challenge | undefined {
    const challenge = challenges.get(keyOf(challenger, opponent));
    if (!challenge) return undefined;
    clearTimeout(challenge.expiry);
    challenges.delete(keyOf(challenger, opponent));
    return challenge;
}

function save(challenger: string, opponent: string, isAccepted: boolean) {
    remove(challenger, opponent);
    const expiry = setTimeout(() => {
        remove(challenger, opponent);
        onOver(challenger, opponent, 'expired');
        onOver(opponent, challenger, 'expired');
    }, CHALLENGE_TTL_MS);
    expiry.unref();
    challenges.set(keyOf(challenger, opponent), { challenger, opponent, isAccepted, expiry });
}

export const recordChallenge = (challenger: string, opponent: string) => save(challenger, opponent, false);

/** False when there is no such challenge any more. */
export function acceptChallenge(challenger: string, opponent: string): boolean {
    if (challenges.get(keyOf(challenger, opponent))?.isAccepted !== false) return false;
    save(challenger, opponent, true);
    return true;
}

function takeAccepted(challenger: string, opponent: string): boolean {
    if (!challenges.get(keyOf(challenger, opponent))?.isAccepted) return false;
    remove(challenger, opponent);
    return true;
}

/** True once per accepted challenge between these two players, whichever of them sent it. */
export function consumeAcceptedChallenge(playerA: string, playerB: string): boolean {
    return takeAccepted(playerA, playerB) || takeAccepted(playerB, playerA);
}

export function clearChallengesBetween(playerA: string, playerB: string) {
    remove(playerA, playerB);
    remove(playerB, playerA);
}

/** For a player who is gone. The others are told. */
export function clearChallengesFor(uid: string) {
    for (const { challenger, opponent } of [...challenges.values()]) {
        if (challenger !== uid && opponent !== uid) continue;
        remove(challenger, opponent);
        onOver(challenger === uid ? opponent : challenger, uid, 'left');
    }
}
