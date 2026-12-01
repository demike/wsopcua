/**
 * Reports an error thrown by application code (an event listener or a request callback) without
 * letting it unwind into the library code that called it.
 *
 * The error is re-thrown in a microtask, so it is still reported as an uncaught error (devtools,
 * `window.onerror`, error monitoring, test runners) instead of being swallowed.
 *
 * See documentation/adr/0001-safe-listeners-on-public-emitters.md
 */
export function reportUncaughtError(err: unknown): void {
  queueMicrotask(() => {
    throw err;
  });
}
