import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleIdentityProvider } from './google.identity';

const google = new GoogleIdentityProvider('client', 'the-secret', 'https://site.example/callback');
const callback = { code: 'the-code', codeVerifier: 'v', nonce: 'n' };

describe('GoogleIdentityProvider', () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports Google's error code when the exchange is refused", async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(Response.json({ error: 'invalid_client' }, { status: 401 })),
    );
    await expect(google.verifyCallback(callback)).rejects.toThrow(
      'google token exchange failed: 401 invalid_client',
    );
  });

  it('still reports the status when the answer is not JSON', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('<html>', { status: 502 })));
    await expect(google.verifyCallback(callback)).rejects.toThrow(
      'google token exchange failed: 502 unknown',
    );
  });
});
