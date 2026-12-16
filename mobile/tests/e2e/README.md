# End-to-end tests of the mobile app logic

Two simulated phones, each its own Node process, run the REAL `mobile/src/hooks/usePermanentP2P.ts` (plus the real `lib/socket`, `chatStore`,
`files`, `kv`, `rtc/*`), bundled with esbuild. Only the React-Native / Expo native modules are stubbed (`stubs/`: SQLite, file system, AppState,
NetInfo, permissions, media library, incall-manager, `react-native-webrtc` -> `@roamhq/wrtc` with a synthetic camera and microphone).
They talk to the REAL Next.js backend (`next dev` from `d:\E-Browser`, real `server/rt.js` + `server/db.js`), a throwaway local PostgreSQL
(`embedded-postgres`), a local PeerServer and a latency / fault proxy. Nothing touches the real database, R2 or Pusher (`.env` is never read;
the harness checks `/api/status` before it starts).

    cd mobile/tests/e2e
    npm install                      # once
    node run.js                      # everything (~11 min); exit code 0 = all passed
    node run.js --skip-slow          # skip the 40+ s scenarios
    node run.js --only "calls,media" # scenarios whose group or name contains one of the words
    node run.js --list
    node run.js --cloud              # ONLY the 'cloud' group: the backend gets cloud storage = a local fake of R2 (lib/fake-r2.js)
    node run.js --runs 5             # repeat the selection (flakiness); every run gets fresh phones
    node dev-env.js &                # keep Postgres + backend running, then:  node run.js --attach --only ...
    node -e "require('fs').writeFileSync('.state/stop','1')"   # stops dev-env.js
    node cleanup.js                  # only after a crash: stop leftovers, restore tsconfig.json, remove .next-e2e + temp dirs

`next dev` rewrites the root `tsconfig.json`; `lib/env.js` snapshots it first and restores it byte-exact at the end.
Results (per scenario: checks, latency metrics, notes) are written to `results/run-*.json`; phone consoles to `logs/phones/`.

## Scenarios (49, plus 5 with `--cloud`)

| group | what is covered |
|---|---|
| identity | first launch id/secret, storage keys, restart keeps the identity, pairing errors (exact texts), pair / unpair / re-pair, identity is bound to the phone (Android ID): a reinstall gives the same id + secret and the server hands the pairing back, an update keeps a stored identity, permissions asked once at first launch (camera + mic, Bluetooth on Android 12+, notifications on Android 13+) and never nagged again |
| messages | ids, order, replies, reactions, delete (everyone / me), seen only when the chat is on screen, direct vs server relay latency, dead channel safety net, offline partner, receipts for an absent sender |
| persistence | history survives a hard kill (order, status, reply, reaction, tombstone), saved before the app can close, "Clear chat" for both (also for a phone that was offline), unpair |
| media | photo direct / via server (300 KB, 1.2 MB) / offline partner, video 3 MB bit-exact with progress, 500 MB + 6 unseen limits, no cloud, channel breaks mid-video, disk full, save to gallery |
| calls | video call with real frames (who is who: luma + frequency), voice call + camera on mid-call, mute / camera / speaker / flip, decline / cancel, callee hang-up, refused permissions, offline partner, 40 s unanswered, background + 8 s outage, other phone killed |
| network | 8 s server outage (direct + relay), lossy link (20 % requests lost, 20 % answers lost), wifi vs 4G burst order, late retry vs "Clear chat", network-back / app-foreground catch-up |
| alerts | phone alerts (Firebase): both channels exist before the token is requested, token registered as `fcm:<token>`, a restart or a rotated token replaces it (one device per account), app to the background / back is reported to the server (`push-away`), the notification shade is cleared on open, no Firebase on the phone = no crash and the chat works |

## Gotchas learned while building this (all were harness bugs, not app bugs)

- Never put an `id` field in an IPC payload (`PhoneProc.send`): it overwrites the request id and the call times out. Use `msgId` etc.
- `wrtc` blocks the whole process if a peer connection with an `RTCVideoSink` attached is closed: the client detaches its frame counters
  first (`E.beforeMediaClose`).
- `wrtc` track members are read-only on the prototype: wrap them with `Object.defineProperty`; `src.stop()` calls `track.stop()` again, so the wrapper
  has a re-entrancy guard (without it: infinite recursion = frozen phone).
- `latest` (the hook result) is set while rendering, observation runs in an effect: message timestamps are stamped at render time.
- `run.js` exits explicitly after the report; a leftover handle must not look like a hang.

## Server side of the phone alerts (no phone needed)

    node rt-push-check.js            # real server/db.js + rt.js + push.js on a throwaway Postgres, only Google is faked (40 checks)
    npm run test:push                # (repo root) unit tests of server/push.js: JWT, payload, grace times, dead tokens

The phone stubs for `expo-notifications` (`stubs/expo-notifications.js`) record every call (`push.*`) and `E2E_PUSH_FAIL=1` makes the fake Firebase fail.

## The cloud route (`--cloud`)

Normal runs have cloud storage OFF (the backend would otherwise talk to the real R2). With `node run.js --cloud` the backend is pointed at
`lib/fake-r2.js` (env `R2_ENDPOINT`, path-style S3 on 127.0.0.1) and only `scenarios/cloud.js` runs: photo 300 KB / 1.2 MB through storage
(presigned PUT, partner presigned GET, byte-identical, object deleted once seen), a photo and a 3 MB video for an offline partner, storage
refusing the upload (403, falls back to the database relay), storage failing a download (500, the partner retries by itself).
The sandbox check allows cloud storage ONLY when it is that local fake (the fake must have answered the backend's own ping).
