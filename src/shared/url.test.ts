import { describe, expect, it } from 'vitest';
import { underBase } from './url';

describe('underBase', () => {
  it('keeps the base path (API served under the website at /api)', () => {
    expect(underBase('https://site.example/api', '/v1/auth/google/callback')).toBe(
      'https://site.example/api/v1/auth/google/callback',
    );
  });

  it('works for a bare origin and tolerates slashes on either side', () => {
    expect(underBase('https://api.example/', 'v1/x')).toBe('https://api.example/v1/x');
    expect(underBase('http://localhost:4000', '/v1/x')).toBe('http://localhost:4000/v1/x');
  });
});
