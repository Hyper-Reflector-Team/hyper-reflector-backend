Backend server scripts for Hyper-Reflector

Requirements to run:

You'll need to create a keys folder in the working directory and two additional files.

/keys

- server.ts

```
const COTURN_IP = SERVER_IP_STRING // this is the server IP, i suggest running this locally or on a cloud server
const COTURN_PORT = SERVER_PORT  // this is the server port
const API_PORT = API_PORT -- this is the express servers port
const SERVER_SECRET = 'some-secret-code-for-server-only-requests'
const MATCH_SECRET = 'a-different-secret-of-at-least-32-characters' // signs match tickets, must not be the same as SERVER_SECRET
const OWNER_UIDS = ['firebase-uid-of-the-owner'] // these accounts can add moderators and do everything moderators can

module.exports = { COTURN_IP, COTURN_PORT, API_PORT, SERVER_SECRET, MATCH_SECRET, OWNER_UIDS }

```

Generate a secret with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
The servers refuse to start when a secret they need is missing. Without OWNER_UIDS they run, but nobody is an owner.
Owners can only be changed in this file, followed by a restart. They add moderators in the app.

- cloudflare.json, needed for matches, which go through Cloudflare's relay, and for real pings between players. Without it, only code
  matches with a direct connection can start.

```
{ "turnKeyId": "...", "turnKeyApiToken": "...", "accountId": "...", "analyticsToken": "...", "monthlyLimitGB": 900 }
```

The first two come from a TURN key made in the Cloudflare dashboard. `analyticsToken` is an API token that only has the
"Account Analytics: Read" permission. The server uses it to check how much data the relay used this month, and gives out no
logins when it can't. Changes to this file work right away, without a restart.

`monthlyLimitGB` counts what Cloudflare charges for, which is free up to 1,000 GB a month. No new logins are given out from
90% of it, and at 100% the ones in use are revoked. They only last 10 minutes anyway. Without it, a limit of 100 MB a month for testing applies, which counts
both directions. `npm run relay:usage` shows the current number.

One player can use 1 GB a day, counted in both directions, so nobody can use up everyone's data. `dailyPlayerLimitGB` changes
that. Cloudflare only sees a label for each player that can't be traced back to the account.

While players are online, the websocket server asks Cloudflare for a login every minute. When it gets none, everyone sees in the
app that matches can't start and why, until it works again. `VNEW_RELAY_CHECK` changes how often, in milliseconds.

The hole puncher reads MATCH_SECRET from its environment. `npm run holepuncher` passes it along from keys/server.ts;
if you run a compiled binary instead, set MATCH_SECRET to the same value yourself.

On the live server, run compiled code instead of the npm scripts, which use far more memory:

```
npm run build
pm2 start ecosystem.config.js
pm2 save
```

After that, `deploy/server.sh` does the everyday work. Add this to `~/.bashrc` for root and for `runner`:

```
alias hr='bash /home/runner/hyper-reflector-backend/deploy/server.sh'
```

`hr update` pulls, builds and restarts whatever changed. Run `hr` on its own to see the other commands.

On the live server, Caddy handles HTTPS and passes requests on to the API and, for /ws, the websocket server. Its config is
deploy/Caddyfile. Both services then need VNEW_TRUST_PROXY=1, which ecosystem.config.js sets, so they read player addresses from
x-forwarded-for. They only trust that header from a proxy on the same machine.

Match streams need [MediaMTX](https://github.com/bluenviron/mediamtx/releases) on the live server. Put its Linux binary at
/home/runner/mediamtx/mediamtx, open UDP port 8189, and run `hr restart`. Streaming stays off without it. Limits such as
viewers per stream and bandwidth per month are the VNEW_STREAM settings in src/websocket-server/config.ts.

IP_LIMITS in the same file sets how much one IP address may do: connections, logins, messages, chat, new lobbies and streams.
They double while a priority user is logged in from that address.

- service_account_key.json (used by both the API and the websocket server)
  // service account key will come from google cloud platform, and you'll need this to host the firebase server.
  // you can create your own firebase account for local testing and use that service_account_key.json
