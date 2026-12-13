/** A provider may ignore cancellation. Its late response must never resume tool dispatch. */
export async function withReviewDeadline<T>(caller: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(30_000)])
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  const stop = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await Promise.race([run(signal), aborted.promise])
  } finally {
    signal.removeEventListener('abort', stop)
  }
}
