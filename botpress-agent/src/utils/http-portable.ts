export const ADDITIONAL_RETRIES = 3

export type RetryOptions = {
  baseDelayMs?: number
  maxDelayMs?: number
  signal?: AbortSignal
  isRetryable?: (error: unknown) => boolean
  /**
   * Retries on top of the first attempt. Defaults to ADDITIONAL_RETRIES for
   * critical idempotent operations; degradable reads (catalog) pass 1 so a
   * missing catalog costs at most one extra round trip, never three.
   */
  additionalRetries?: number
}

export class StudyxHttpError extends Error {
  constructor(
    public readonly code: string,
    public readonly retryable: boolean,
    public readonly status: number | null = null,
    public readonly attempts = 1,
    public readonly payload: unknown = null,
  ) {
    super(code)
    this.name = 'StudyxHttpError'
  }

  withAttempts(attempts: number): StudyxHttpError {
    return new StudyxHttpError(this.code, this.retryable, this.status, attempts, this.payload)
  }
}

export function isRetryableStatus(status: number): boolean {
  return [408, 425, 429, 500, 502, 503, 504].includes(status)
}

function defaultRetryable(error: unknown): boolean {
  if (error instanceof StudyxHttpError) return error.retryable
  if (error instanceof DOMException && error.name === 'AbortError') return true
  return error instanceof TypeError
}

function randomDelay(
  retryIndex: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** retryIndex)
  return Math.floor(Math.random() * (ceiling + 1))
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted)
    return Promise.reject(new DOMException('Aborted', 'AbortError'))

  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        reject(new DOMException('Aborted', 'AbortError'))
      },
      { once: true },
    )
  })
}

export async function withFullJitterRetry<T>(
  operation: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<T> {
  const baseDelayMs = options.baseDelayMs ?? 250
  const maxDelayMs = options.maxDelayMs ?? 2000
  const retryable = options.isRetryable ?? defaultRetryable
  const additionalRetries = Math.max(
    0,
    options.additionalRetries ?? ADDITIONAL_RETRIES,
  )
  let lastError: unknown
  let attempts = 0

  for (let attempt = 0; attempt <= additionalRetries; attempt++) {
    attempts = attempt + 1
    if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError')

    try {
      return await operation(attempt)
    } catch (error) {
      lastError = error
      if (!retryable(error) || attempt === additionalRetries) break
      await sleep(randomDelay(attempt, baseDelayMs, maxDelayMs), options.signal)
    }
  }

  if (lastError instanceof StudyxHttpError) {
    throw lastError.withAttempts(attempts)
  }
  throw lastError
}

