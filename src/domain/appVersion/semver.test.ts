import { describe, expect, it } from 'vitest';
import { compareSemver, isBelow, parseSemver } from './semver';

const cmp = (a: string, b: string) => compareSemver(parseSemver(a)!, parseSemver(b)!);

describe('semver', () => {
  it('parses releases, pre-releases and build metadata', () => {
    expect(parseSemver('1.2.3')).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseSemver('1.2.3-beta.2+sha.5')).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ['beta', 2],
    });
  });

  it.each(['', '1', '1.2', '1.2.3.4', 'v1.2.3', '01.2.3', '1.2.3-', '1.2.x', ' 1.2.3x'])(
    'rejects %j',
    (v) => {
      expect(parseSemver(v)).toBeNull();
    },
  );

  it('orders numerically, not as text', () => {
    expect(cmp('0.10.0', '0.9.9')).toBe(1);
    expect(cmp('1.0.0', '0.99.99')).toBe(1);
    expect(cmp('2.1.3', '2.1.3')).toBe(0);
  });

  it('puts a pre-release below its release, and orders pre-releases (semver §11)', () => {
    const order = [
      '1.0.0-alpha',
      '1.0.0-alpha.1',
      '1.0.0-alpha.beta',
      '1.0.0-beta',
      '1.0.0-beta.2',
      '1.0.0-beta.11',
      '1.0.0-rc.1',
      '1.0.0',
    ];
    for (let i = 1; i < order.length; i++) expect(cmp(order[i - 1]!, order[i]!)).toBe(-1);
  });

  it('ignores build metadata', () => {
    expect(cmp('1.0.0+a', '1.0.0+b')).toBe(0);
  });

  it('isBelow: equal is supported, older is not, unparseable fails closed', () => {
    expect(isBelow('1.4.0', '1.4.0')).toBe(false);
    expect(isBelow('1.4.1', '1.4.0')).toBe(false);
    expect(isBelow('1.3.9', '1.4.0')).toBe(true);
    expect(isBelow('1.4.0-rc.1', '1.4.0')).toBe(true);
    expect(isBelow('garbage', '1.4.0')).toBe(true);
    expect(() => isBelow('1.0.0', 'bad')).toThrow();
  });
});
