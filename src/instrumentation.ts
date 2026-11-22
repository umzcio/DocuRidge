/**
 * Next runs `register` once in the server process, before it serves any
 * request. The one thing done here is what has no other place: the bound on
 * request bodies in flight sits in front of Next's own HTTP handling
 * (src/lib/net/body-admission.ts says why it cannot live in the middleware).
 *
 * This file is compiled for the middleware's runtime too, which has no
 * `node:http`: the Node part is in a file of its own, imported only inside
 * this comparison, which the compiler resolves and so leaves the import out
 * of the other build. (An early return instead does not: the build fails.)
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { installOnHttpServers } = await import('./instrumentation.node');
    installOnHttpServers();
  }
}
