// Guesses the ping between two players. Each app times its own connection to Cloudflare, which covers the slow
// and unpredictable part near the player. The rest is distance: light in fibre covers about 100 km per
// millisecond there and back, and cables take a longer way than a straight line.
import { getDistance } from 'geolib';

import { ConnectedUser } from '../types';

const KM_PER_MS = 100;
const DETOUR = 1.3;
const USUAL_CONNECTION_MS = 10;

type Located = Pick<ConnectedUser, 'pingLat' | 'pingLon' | 'connection'>;

/** Null while we don't know where one of them is. */
export function estimatePing(a: Located, b: Located): number | null {
    const points = [a, b].map(({ pingLat, pingLon }) => ({ latitude: pingLat!, longitude: pingLon! }));
    if (!points.every(({ latitude, longitude }) => Number.isFinite(latitude) && Number.isFinite(longitude))) return null;

    const km = getDistance(points[0], points[1]) / 1000;
    const connections = (a.connection?.ms ?? USUAL_CONNECTION_MS) + (b.connection?.ms ?? USUAL_CONNECTION_MS);
    return Math.round((km / KM_PER_MS) * DETOUR + connections);
}
