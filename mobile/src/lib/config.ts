// Build-time configuration. Values come from `mobile/.env` (EXPO_PUBLIC_* variables are inlined by Expo at bundle time).
//
//   EXPO_PUBLIC_API_URL      https://<your-app>.vercel.app   (the Next.js deployment the web app runs on; no trailing slash)
//   EXPO_PUBLIC_SECRET_CODE  the code typed into the fake browser's address bar to open the chat (same as the web app)

const raw = (process.env.EXPO_PUBLIC_API_URL || '').trim();

/** Absolute origin of the backend, without a trailing slash. Empty when not configured (the app then shows a notice). */
export const API_URL = raw.replace(/\/+$/, '');

export const SECRET_CODE = (process.env.EXPO_PUBLIC_SECRET_CODE || '28112005').trim();

/** Shown in "Share my code" (the web app shares its own origin). */
export const WEB_ORIGIN = API_URL;

export const isBackendConfigured = () => /^https?:\/\//.test(API_URL);
