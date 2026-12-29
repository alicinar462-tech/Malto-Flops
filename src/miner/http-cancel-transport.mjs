function isAllowedUrl(urlString, { allowLoopbackHttp = false } = {}) {
  try {
    const parsed = new URL(urlString);
    if (parsed.protocol === 'https:') return true;
    if (allowLoopbackHttp && parsed.protocol === 'http:') {
      const host = parsed.hostname.toLowerCase();
      return host === '127.0.0.1' || host === 'localhost' || host === '::1';
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Execute a cancelable read-only HTTP request with strict AbortSignal chaining,
 * timeout enforcement, connection-close handling, and protection against late
 * completions or unhandled rejections from non-cancellable backends.
 *
 * NOTE: Local abort/timeout NEVER guarantees that a remote server stopped work.
 */
export async function executeCancelableHttpRequest({
  url,
  method = 'GET',
  headers = {},
  timeoutMs = 5_000,
  signal = null,
  fetchImpl = fetch,
  allowLoopbackHttp = false
} = {}) {
  const startedAtMs = Date.now();
  const elapsedMs = () => Math.max(0, Date.now() - startedAtMs);

  if (!isAllowedUrl(url, { allowLoopbackHttp })) {
    return Object.freeze({
      ok: false,
      status: 'blocked_url',
      errorCode: 'DISALLOWED_URL',
      httpStatus: null,
      body: null,
      durationMs: elapsedMs(),
      signalAborted: false,
      timedOut: false,
      cancelledByCaller: false,
      externalServerStopGuaranteed: false,
      error: 'Only HTTPS endpoints (or explicitly allowed loopback HTTP) are permitted.'
    });
  }

  if (String(method).toUpperCase() !== 'GET') {
    return Object.freeze({
      ok: false,
      status: 'blocked_method',
      errorCode: 'READ_ONLY_ONLY',
      httpStatus: null,
      body: null,
      durationMs: elapsedMs(),
      signalAborted: false,
      timedOut: false,
      cancelledByCaller: false,
      externalServerStopGuaranteed: false,
      error: 'Only read-only GET requests are allowed in Stage M transport verification.'
    });
  }

  if (signal?.aborted) {
    return Object.freeze({
      ok: false,
      status: 'aborted',
      errorCode: 'ABORTED',
      httpStatus: null,
      body: null,
      durationMs: elapsedMs(),
      signalAborted: true,
      timedOut: false,
      cancelledByCaller: true,
      externalServerStopGuaranteed: false,
      error: 'Request aborted before dispatch.'
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  let cancelledByCaller = false;
  let settled = false;
  let timer = null;

  const onCallerAbort = () => {
    if (settled) return;
    cancelledByCaller = true;
    controller.abort();
  };

  if (signal) signal.addEventListener('abort', onCallerAbort, { once: true });

  const abortPromise = new Promise((_, reject) => {
    const onAbort = () => {
      const err = new Error(timedOut ? `HTTP request timed out after ${timeoutMs} ms.` : 'HTTP request cancelled by caller.');
      err.code = timedOut ? 'HTTP_TIMEOUT' : 'ABORTED';
      reject(err);
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    if (Number.isSafeInteger(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        controller.abort();
      }, timeoutMs);
    }
  });

  const rawPromise = Promise.resolve().then(() =>
    fetchImpl(url, {
      method: 'GET',
      headers,
      signal: controller.signal
    })
  );
  // Ensure late rejections from non-cancellable backends never surface as unhandled rejections.
  rawPromise.catch(() => {});

  try {
    const response = await Promise.race([rawPromise, abortPromise]);
    settled = true;
    const httpStatus = typeof response?.status === 'number' ? response.status : null;
    const body = typeof response?.text === 'function' ? await response.text() : null;
    return Object.freeze({
      ok: Boolean(response?.ok),
      status: response?.ok ? 'ok' : 'http_error',
      errorCode: response?.ok ? null : `HTTP_${httpStatus ?? 'ERROR'}`,
      httpStatus,
      body,
      durationMs: elapsedMs(),
      signalAborted: controller.signal.aborted,
      timedOut: false,
      cancelledByCaller: false,
      externalServerStopGuaranteed: false,
      error: response?.ok ? null : `HTTP ${httpStatus ?? 'error'}`
    });
  } catch (error) {
    settled = true;
    const isTimeout = timedOut || error?.code === 'HTTP_TIMEOUT';
    const isAbort = cancelledByCaller || error?.code === 'ABORTED' || error?.name === 'AbortError';
    const isConnReset = /econnreset|socket hang up|closed|network|fetch failed/i.test(String(error?.message || ''));
    const status = isTimeout ? 'timed_out' : (isAbort ? 'aborted' : (isConnReset ? 'connection_closed' : 'network_error'));
    const errorCode = isTimeout ? 'HTTP_TIMEOUT' : (isAbort ? 'ABORTED' : (isConnReset ? 'CONNECTION_CLOSED' : 'NETWORK_ERROR'));
    return Object.freeze({
      ok: false,
      status,
      errorCode,
      httpStatus: null,
      body: null,
      durationMs: elapsedMs(),
      signalAborted: controller.signal.aborted,
      timedOut: isTimeout,
      cancelledByCaller: isAbort && !isTimeout,
      externalServerStopGuaranteed: false,
      error: String(error?.message || status).slice(0, 240)
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onCallerAbort);
  }
}
