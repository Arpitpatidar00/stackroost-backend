import { z } from 'zod';

const device = {
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/, 'opaque device id'),
  deviceName: z.string().trim().min(1).max(80),
  appVersion: z.string().regex(/^\d+\.\d+\.\d+([-+][\w.-]+)?$/, 'semver'),
};

export const activateSchema = {
  body: z.object({ licenseKey: z.string().min(10).max(64), ...device }),
};

export const refreshSchema = {
  body: z.object({ token: z.string().min(20).max(4096), appVersion: device.appVersion }),
};

/** base64url of 32 bytes: a PKCE S256 challenge, and the app's code verifier. */
const pkceValue = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'base64url, 43 characters');

/** Website: the signed-in user lets the app on this Mac use their license. */
export const connectCodeSchema = { body: z.object({ codeChallenge: pkceValue }) };

/** App: the code the browser brought back, proven with the verifier only the app knows. */
export const connectSchema = {
  body: z.object({ code: z.string().min(20).max(1024), codeVerifier: pkceValue, ...device }),
};

/** By key, or by token on a Mac that signed in with Google and never saw the key. */
export const deactivateSchema = {
  body: z.union([
    z.object({ licenseKey: z.string().min(10).max(64), deviceId: device.deviceId }),
    z.object({ token: z.string().min(20).max(4096) }),
  ]),
};
