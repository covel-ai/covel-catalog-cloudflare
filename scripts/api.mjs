import { sha256 } from '@covel/catalog-kit/hash';

const TRANSIENT_ERROR_NAMES = new Set(['TypeError', 'TimeoutError', 'AbortError']);
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_ABORTED',
]);

export function isTransientTransportError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.retryable === true) return true;
  if (TRANSIENT_ERROR_NAMES.has(error.name)) return true;
  if (typeof error.code === 'string' && TRANSIENT_ERROR_CODES.has(error.code)) return true;
  return Boolean(error.cause && error.cause !== error && isTransientTransportError(error.cause));
}

function classifyTransportError(error) {
  if (!isTransientTransportError(error)) return error;
  const timeout =
    error.name === 'TimeoutError' ||
    /TIMEOUT|TIMEDOUT/.test(String(error.code ?? '')) ||
    /TIMEOUT|TIMEDOUT/.test(String(error.cause?.code ?? ''));
  const wrapped = new Error(`Catalog API transport error: ${error.name || 'Error'}`, { cause: error });
  wrapped.name = 'ApiTransportError';
  wrapped.code = timeout ? 'transport_timeout' : 'transport_error';
  wrapped.retryable = true;
  return wrapped;
}

export function apiClient({ url, token, fetchImpl = fetch }) {
  const base = new URL(url);
  if (
    base.pathname !== '/' ||
    base.username ||
    base.password ||
    base.search ||
    base.hash ||
    !(
      base.protocol === 'https:' ||
      (base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname))
    )
  ) {
    throw new Error('Expected HTTPS API origin');
  }
  const request = async (path, { method = 'POST', data, bytes, headers = {} } = {}) => {
    const body = bytes ?? (data === undefined ? undefined : JSON.stringify(data));
    const targetUrl = `${base.origin}${path}`;
    const requestHeaders = {
      Authorization: `Bearer ${token}`,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(body === undefined ? {} : { 'Content-Length': String(Buffer.byteLength(body)) }),
      ...headers,
    };
    // Validate URL, method, headers, and body outside the transport catch so
    // permanent request-construction TypeErrors are never misclassified as retryable.
    new Request(targetUrl, { method, redirect: 'error', headers: requestHeaders, body });
    let response;
    try {
      response = await fetchImpl(targetUrl, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(90000),
        headers: requestHeaders,
        body,
      });
    } catch (error) {
      throw classifyTransportError(error);
    }
    if (!response.ok) {
      const error = new Error(`Catalog API ${response.status}`);
      error.status = response.status;
      error.code = (await response.json().catch(() => null))?.code;
      throw error;
    }
    return response;
  };
  const json = async (path, options) => {
    const response = await request(path, options);
    try {
      return await response.json();
    } catch (error) {
      throw classifyTransportError(error);
    }
  };
  return { request, json };
}

export function remoteCheckpoint(client, path) {
  return {
    async load() {
      const response = await client.request(path, { method: 'GET' });
      let text;
      try {
        text = await response.text();
      } catch (error) {
        throw classifyTransportError(error);
      }
      const expected = response.headers.get('x-content-sha256');
      if (expected && sha256(text) !== expected) throw new Error('Checkpoint digest mismatch');
      return JSON.parse(text) ?? undefined;
    },
    async save(value) {
      const bytes = Buffer.from(JSON.stringify(value));
      await client.json(path, {
        method: 'PUT',
        bytes,
        headers: { 'Content-Type': 'application/json', 'x-content-sha256': sha256(bytes) },
      });
    },
  };
}
