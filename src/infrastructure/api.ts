export function apiUrl(path: string): string {
  const base = import.meta.env.VITE_CHAT_BASE_URL || '/api/chat/completions';
  return new URL(`/api${path}`, new URL(base, window.location.origin)).toString();
}

/**
 * Fired whenever the server answers 401. The auth provider listens and drops the
 * UI back to the login form; without this, an expired cookie leaves a page that
 * looks alive but silently fails every action.
 */
export const UNAUTHORIZED_EVENT = 'agentforge:unauthorized';

/**
 * A refusal that kept its status, because "not found" and "not allowed" are
 * different sentences and the caller is the only one that can tell which the
 * reader needs to hear. The message is still the server's or the caller's.
 */
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function notifyUnauthorized() {
  window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
}

export function watchAuth(response: Response): Response {
  if (response.status === 401) notifyUnauthorized();
  return response;
}

/**
 * Fired when the server refuses an anonymous turn. Separate from 401 because the
 * visitor is not signed out -- there was never a session to lose -- and the
 * dialog it opens says "trial used up" rather than "session expired".
 */
export const GUEST_LIMIT_EVENT = 'agentforge:guest-limit';

export function notifyGuestLimit() {
  window.dispatchEvent(new Event(GUEST_LIMIT_EVENT));
}

/**
 * The API answers a refused anonymous turn with `detail: {code, reason}`, which
 * the plain error reader would flatten into a useless string. Recognise it here
 * so the provider can open the right dialog, and let the caller keep its message.
 */
export function isGuestLimit(detail: unknown): boolean {
  return Boolean(detail && typeof detail === 'object'
    && (detail as { code?: string }).code === 'guest_limit');
}

export async function consumeSSE<T>(
  response: Response,
  onEvent: (event: T) => void,
  isDone: (event: T) => boolean,
  incompleteMessage: string,
): Promise<void> {
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) {
    throw new Error(incompleteMessage);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let completed = false;
  const parse = (block: string) => {
    const data = block.split('\n').filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    const event = JSON.parse(data) as T;
    completed ||= isDone(event);
    onEvent(event);
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // Normalize only complete frames: CRLF may straddle network chunks.
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        parse(buffer.slice(0, match.index).replace(/\r\n/g, '\n'));
        buffer = buffer.slice(match.index + match[0].length);
      }
      if (done) break;
    }
    if (buffer.trim()) parse(buffer);
    if (!completed) throw new Error(incompleteMessage);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function postJSON(path: string, body: unknown, headers: HeadersInit, signal?: AbortSignal) {
  return fetch(apiUrl(path), {
    method: 'POST', signal, headers: { ...headers, 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(body),
  }).then(watchAuth);
}

/** POST/PUT/DELETE for the CRUD endpoints, which share one shape of answer. */
export function requestJSON(method: 'POST' | 'PUT' | 'DELETE', path: string, body?: unknown,
  headers: HeadersInit = {}, signal?: AbortSignal) {
  return fetch(apiUrl(path), {
    method, signal,
    headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(watchAuth);
}

