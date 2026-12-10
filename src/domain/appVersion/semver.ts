/**
 * Semantic versions as the desktop app reports them (`CARGO_PKG_VERSION`):
 * MAJOR.MINOR.PATCH with an optional pre-release (`-beta.2`) and build (`+abc`).
 * Ordering follows semver 2.0: build metadata is ignored and a pre-release
 * sorts below its release (1.2.0-beta.1 < 1.2.0).
 */
export interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
}

const PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?$/;

/** Same shape the zod schemas accept; use it to validate input. */
export const SEMVER_PATTERN = PATTERN;

export function parseSemver(version: string): SemVer | null {
  const m = PATTERN.exec(version.trim());
  if (!m) return null;
  const [major, minor, patch] = [m[1], m[2], m[3]].map(Number) as [number, number, number];
  if (![major, minor, patch].every(Number.isSafeInteger)) return null;
  const prerelease = m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : [];
  return { major, minor, patch, prerelease };
}

function comparePrerelease(a: SemVer['prerelease'], b: SemVer['prerelease']): number {
  if (a.length === 0 || b.length === 0) return Math.sign(b.length - a.length); // release > pre-release
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x < y ? -1 : 1;
    if (typeof x === 'number') return -1; // numeric identifiers sort first
    if (typeof y === 'number') return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** -1, 0 or 1. */
export function compareSemver(a: SemVer, b: SemVer): number {
  for (const k of ['major', 'minor', 'patch'] as const) {
    if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

/**
 * Is `current` older than `minimum`? An unparseable `current` counts as older
 * (fail closed: a build we can't place is not known to be supported).
 */
export function isBelow(current: string, minimum: string): boolean {
  const min = parseSemver(minimum);
  if (!min) throw new Error(`invalid minimum version: ${minimum}`);
  const cur = parseSemver(current);
  return !cur || compareSemver(cur, min) < 0;
}
