/** Every dashboard request to the server goes through here, so sign-in handling lives in one place. */
type Options = { timeoutMs?: number; signal?: AbortSignal }
export type ApiReply<T> = { ok: boolean; status: number; data: T }

const expiredHandlers = new Set<(token: string) => void>()
/** Called with the token the server refused, so a late reply cannot end a newer session. */
export function onSessionExpired(handler: (token: string) => void): () => void {
  expiredHandlers.add(handler)
  return () => { expiredHandlers.delete(handler) }
}

/** Sends the request only. Most callers want postApi or postOrThrow. */
export async function sendApi(token: string, path: string, body: object = {}, { timeoutMs, signal }: Options = {}): Promise<Response> {
  const signals = [signal, timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined].filter((item): item is AbortSignal => !!item)
  const response = await fetch(path, {
    method: 'POST', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
  })
  if (token && response.status === 401) for (const handler of expiredHandlers) handler(token)
  return response
}

/** `ok` means that both the HTTP status and the server's own `success` flag are good. Throws when no JSON arrives. */
export async function postApi<T = any>(token: string, path: string, body?: object, options?: Options): Promise<ApiReply<T>> {
  const response = await sendApi(token, path, body, options)
  const data = await response.json().catch(error => {
    if (error instanceof SyntaxError) throw Error('서버 응답 형식 오류 (HTTP ' + response.status + ')')
    throw error
  })
  return { ok: response.ok && data?.success === true, status: response.status, data }
}

/** Returns the reply body, or throws the server's message when the request did not succeed. */
export async function postOrThrow<T = any>(token: string, path: string, body: object, failure: string, options?: Options): Promise<T> {
  const { ok, data } = await postApi(token, path, body, options)
  if (!ok) throw Error(data?.message || failure)
  return data
}
