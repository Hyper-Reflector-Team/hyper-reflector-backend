import { connectedUsers } from '../state';

export const isPriority = (uid: string) => connectedUsers.get(uid)?.isPriority === true;

/** Priority users have limits too, just twice as high. */
export const limitFactor = (uid: string) => (isPriority(uid) ? 2 : 1);
