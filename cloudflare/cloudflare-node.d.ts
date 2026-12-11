/** workerd's bridge from a Worker fetch to a node:http server (nodejs_compat). */
declare module 'cloudflare:node' {
  export function httpServerHandler(options: { port: number }): {
    fetch(request: Request, env: unknown, ctx: unknown): Promise<Response>;
  };
}
