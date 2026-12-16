# E-Browser Android app: TODO

Kya ho chuka hai aur kya baaki hai. Ye file `project_rn-port-todo` (Claude memory) ka mirror hai; dono ko saath update karna.
Last updated: 2026-12-16.

## DONE

**App (`mobile/`, Expo SDK 58, Android only)**
- [x] Identity (P2P-XXXXXX), secret code, pairing / unpair / re-pair
- [x] Chat: text, reply, reactions, delete for me / for everyone, seen receipts, unseen badge
- [x] Photo / video / file bhejna (R2 ke through), SQLite history (app band karke kholne par chat bacha rehta hai)
- [x] Voice + video call, speaker / earpiece, camera switch, call history, background mein call (Kotlin foreground service `modules/call-service`)
- [x] Permissions app ke pehle start par ek hi baar maangta hai: camera + microphone, Bluetooth (Android 12+), notifications (Android 13+). Dobara nahi poochta. Code: `mobile/src/lib/permissions.ts`
- [x] Bug fix: "seen" receipt SQLite history load hone se pehle aaye to doosra bubble ban jaata tha

**Web (Vercel)**
- [x] Browser menu mein "Android app" option, aur Install card mein "Download app" button. Hamesha dikhta hai (iPhone par aur installed PWA mein nahi)
- [x] APK mojood ho to download shuru hota hai; nahi to message: "The app is not available yet."
- [x] `/api/apk` route (`APK_URL` env ya R2 mein `app/e-browser.apk`), upload script: `npm run apk:upload -- path/to/app.apk`
- [x] Native app ke andar download ka koi option nahi (sirf web mein)

**Tests (sab local throwaway Postgres/Next/PeerServer par, asli `.env` kabhi nahi chhoota)**
- [x] `mobile/tests/rtc` (34), `mobile/tests/transport`, `mobile/tests/e2e` (49 scenarios + 5 `--cloud` scenarios; README us folder mein)
- [x] Checks: mobile `tsc` + `expo lint`, root `tsc`, `next build`, `expo-doctor` 19/20, `expo prebuild`
- [x] Push se pehle: e2e 42/42 pass, pre-push code review (web UI, server, permissions). Review mein `/api/apk` ka 60 s "not found" cache mila, theek kiya: sirf mila hua file cache hota hai, download par R2 dobara check hota hai

## PENDING: aapke haath se

- [x] **Supabase database theek (2026-12-16 ~22:20):** naya password Vercel `DATABASE_URL` (URL-encoded) me; `/api/status` -> `database:true`, `/api/rt` 200. Local `.env` me bhi wahi. Password kamzor hai: baad me lamba random password se badlo (Vercel + .env dono me)

- [x] Asli Vercel URL (`https://ebrowser.vercel.app`) `mobile/.env`, `mobile/.env.example` aur `mobile/eas.json` (`env.EXPO_PUBLIC_API_URL`) mein set ho gaya. `EXPO_PUBLIC_SECRET_CODE` eas.json mein nahi hai (commit nahi karna); default `28112005` hai, web ka code alag ho to `eas env:create` se set karo
- [x] **APK ban gayi aur live hai (2026-12-16):** GitHub Actions ne build kiya (3 min), Release `android-app` me `E-Browser.apk` (~90 MB), `https://ebrowser.vercel.app/api/apk?info=1` -> `available:true`, download test pass. Aage ke builds khud hote hain (mobile/ badalne par push ke baad) ya Actions -> Run workflow. Fail ho to run page par laal error box me log aata hai
- [ ] Web ka unlock code default `28112005` se alag ho to GitHub secret `EXPO_PUBLIC_SECRET_CODE` banao
- [ ] **Keyboard fix (code me hai, abhi commit/push nahi):** pairing screen ab `KeyboardAwareScrollView` (Partner code + Pair button keyboard ke neeche nahi rehte); chat message box aur browser toolbar se keyboard khulte waqt extra bottom gap hata. tsc, lint, Android bundle pass; asli phone par dekha nahi. Push ke baad GitHub Actions nayi APK banayega, phir phone par update install karke test karo
- [ ] Phone par APK install karke dekho (Chrome -> ebrowser.vercel.app -> Download app) aur do asli phones par test: permission popups, asli camera/mic call, app background mein ho tab call, speaker/earpiece, photo/video, app kill karke chat bacha rehta hai, airplane mode
- [ ] Push ke baad live site par "Android app" option khud check karo

## PENDING: mera kaam / aapki OK chahiye

- [ ] **Ghost-row backend bug** (web mein bhi hai): jawab kho jaane par sender ka retry, receiver ke "seen" se delete hui server row dobara bana deta hai (24 ghante tak). Fix ke liye backend deploy lagega, isliye aapki OK chahiye. Repro: `mobile/tests/e2e/repro-ghost-row.js`
- [ ] Pehla native build fail ho sakta hai (Kotlin abhi tak compile nahi hua, local Android SDK nahi hai). Fail ho to build log bhejna, main fix karunga
- [ ] `react-native-incall-manager` New Architecture par "untested" hai. Awaaz ka routing galat ho to pehle isi par shak
- [ ] Agar Bluetooth ("nearby devices") wala startup permission nahi chahiye to hata dena aasaan hai
- [x] **Phone alerts (FCM), pushed (5b6cdf4) + disguise:** app band ho to bhi message/call par browser-news jaisi notification ("Weather: Clear skies expected this evening", "5 ways to speed up your browser" ...; 16 harmless headlines, lock screen par khuli, channel naam "Top stories"/"Daily briefing"). Call par koi ringtone nahi: ek chhota vibrate + normal notification sound; app khuli ho tab bhi sirf vibrate. Naam/message/"call" shabd kabhi nahi.
- [x] **Device ki permanent key:** identity ab phone ke Android ID se banti hai (`mobile/src/lib/deviceIdentity.ts`): uninstall + reinstall par wahi id + secret, server pairing wapas de deta hai. Pehle se installed app apni purani id rakhti hai (update par kuch nahi badalta); pehli baar reinstall par naya (device wali) id banegi, uske baad hamesha wahi. Factory reset ya APK signing key badalne par id badal jati hai.
- [ ] **Aapko karna hai (phone alerts):** Firebase service-account key Vercel me `FIREBASE_SERVICE_ACCOUNT` (Secret) — ho chuka (`/api/status` -> `phoneAlerts:true`). Nayi APK dono phones par upar se install karo (uninstall nahi), notification permission Allow karo, phir test. App background me ho (polling chalti rehti hai) tab bhi `push-away` flag se alert jata hai. Checks: e2e + `--cloud`, `rt-push-check.js`, `push.test.js`, tsc, lint, `expo export`, `expo prebuild` (google-services + FCM manifest sahi).
- [ ] Phone alerts sirf alert dete hain (tap par app khulti hai, call ka asli Accept/Decline wahi app ke andar). Baad mein (phase 2): notification me Accept/Decline buttons aur poori screen ka ring (custom Kotlin `modules/call-service`)
- [ ] Ek baar unexplained flake: offline-call scenario ka pehla `startCall` idle gaya tha, 12 fresh runs mein dobara nahi aaya
