# E-Browser — Android app (React Native / Expo)

The same app as the web version (`../`), as a native Android APK: a fake browser with a hidden 1-to-1 chat and calls behind a secret code. It talks to the SAME backend (the Next.js API on Vercel) — nothing on the server changes.

## Setup

1. `cp .env.example .env` and fill in:
   - `EXPO_PUBLIC_API_URL` — the Vercel URL of the web app (no trailing slash)
   - `EXPO_PUBLIC_SECRET_CODE` — the unlock code (same as `NEXT_PUBLIC_SECRET_CODE` on the web)
2. `npm install`
3. Checks: `npm run typecheck`, `npm run lint`, `npx expo-doctor`

## Build the APK (EAS cloud; no Android Studio needed)

```
npx eas-cli@latest login
npx eas-cli@latest init            # links the project to your Expo account (first time only)
npx eas-cli@latest build -p android --profile preview
```
The build page shows an **Install** button / APK link: open it on each phone and install.

For day-to-day JS changes without rebuilding: `eas build -p android --profile development` once, then `npx expo start --tunnel` and open the dev client.

## Layout

- `src/hooks/usePermanentP2P.ts` — identity, pairing, chat, media, calls (port of the web hook)
- `src/lib/socket.ts` — `/api/rt` long-polling client (port of the web transport)
- `src/rtc/` — PeerJS-compatible signalling + WebRTC on `react-native-webrtc`
- `src/lib/chatStore.ts`, `files.ts`, `kv.ts` — on-device storage (SQLite + files)
- `src/screens/` — `FakeBrowser` (disguise) and `SecretChat` (pairing / chat / calls)
- `src/components/` — `ChatSheet`, `CameraCapture`, `VideoPlayer`, `CallControls`
- `modules/call-service/` — Android foreground service that keeps a call alive in the background
