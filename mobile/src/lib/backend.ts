import { API_URL } from './config';

// The web app lives on the same origin as its API, so it uses relative paths. A native app has no origin: every path is
// resolved against the configured deployment.
export const backendUrl = (path: string): string => `${API_URL}${path.startsWith('/') ? path : `/${path}`}`;
