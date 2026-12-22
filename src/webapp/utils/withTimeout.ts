/** Longest wait for a periodic request; below the poll intervals, so polls do not pile up. */
export const POLL_TIMEOUT_MS = 8000;

/**
 * `promise`, or a failure after {@link POLL_TIMEOUT_MS}. A server that lost its
 * power or network never answers and never refuses, and without this the page
 * would wait for it with old figures on screen.
 */
export function withTimeout<T>(promise: Promise<T>, controller: AbortController): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("The server does not answer"));
      controller.abort();
    }, POLL_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
