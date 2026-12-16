# Backend + transport tests for the mobile realtime client

Runs the REAL `mobile/src/lib/socket.ts` (class `RtSocket`, bundled with esbuild, `react-native` / netinfo stubbed) against the REAL
Next.js backend (`next dev` from `d:\E-Browser`, real `server/rt.js` + `server/db.js`), a throwaway local PostgreSQL
(`embedded-postgres`, temp dir, deleted afterwards) and a latency/fault proxy. Nothing touches the real database, R2 or Pusher
(`.env` is never read by the tests; the dev server gets overriding env vars and the harness verifies `/api/status`).

    cd mobile/tests/transport
    npm install                  # once (own devDependencies, nothing in mobile/ or the web app is touched)
    node run.js                  # whole suite (~12 min), prints a table + per-profile latency, writes results/run-*.json
    node run.js --skip-slow      # skip the 40-60 s scenarios
    node run.js --only "calls,messages@bad"
    node dev-env.js &            # keep Postgres + backend running, then:  node run.js --attach --only ...
    node -e "require('fs').writeFileSync('.state/stop','1')"   # stops dev-env.js
    node cleanup.js              # only after a crash: restores tsconfig.json / next-env.d.ts, removes .next-test

`next dev` rewrites `tsconfig.json`; `lib/env.js` snapshots it (and `next-env.d.ts`) first and restores it byte-exact at the end.
Exit code 0 = all scenarios passed.

## Proving a proposed fix without touching the app

    node fixes/make-patched.js all           # writes fixes/socket.patched.ts = copy of src/lib/socket.ts + the proposed fixes
    RT_SOCKET_TS=fixes/socket.patched.ts node run.js --attach --only "NetInfo,blackout"

(`lib/bundle.js` bundles whatever `RT_SOCKET_TS` points to instead of the real file.)
