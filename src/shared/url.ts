/**
 * `path` under a base URL that may itself have a path (the API behind the
 * website is `<site>/api`). `new URL('/v1/x', base)` would drop that path.
 */
export const underBase = (base: string, path: string) =>
  `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
