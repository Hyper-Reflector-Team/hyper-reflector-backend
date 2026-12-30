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

module.exports = { COTURN_IP, COTURN_PORT, API_PORT, SERVER_SECRET, MATCH_SECRET }

```

Generate a secret with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
The servers refuse to start when a secret they need is missing.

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

- service_account_key.json (used by both the API and the websocket server)
  // service account key will come from google cloud platform, and you'll need this to host the firebase server.
  // you can create your own firebase account for local testing and use that service_account_key.json
