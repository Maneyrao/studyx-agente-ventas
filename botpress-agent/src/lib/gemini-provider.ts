export const DEFAULT_GEMINI_MULTIMODAL_MODEL = 'gemini-3.5-flash-lite'

// Never log a provider URL, headers, user input, or the response body.
export function reportGeminiHttpError(operation: 'image' | 'audio' | 'brain', status: number): void {
  console.warn(JSON.stringify({ event: 'gemini.http_error', operation, status }))
}
