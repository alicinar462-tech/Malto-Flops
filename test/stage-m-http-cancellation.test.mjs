import test from 'node:test';
import assert from 'node:assert/strict';
import { executeCancelableHttpRequest } from '../src/miner/http-cancel-transport.mjs';

test('HTTP transport forwards AbortSignal, aborts on timeout, and never guarantees remote stop', async () => {
  let receivedSignal = null;
  let aborted = false;
  const mockFetch = async (_url, { signal }) => {
    receivedSignal = signal;
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, 250);
      signal.addEventListener('abort', () => {
        aborted = true;
        clearTimeout(t);
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      }, { once: true });
    });
    return { ok: true, status: 200, text: async () => 'late' };
  };

  const res = await executeCancelableHttpRequest({
    url: 'https://example.invalid/health',
    timeoutMs: 25,
    fetchImpl: mockFetch
  });

  assert.ok(receivedSignal);
  assert.equal(aborted, true);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'timed_out');
  assert.equal(res.errorCode, 'HTTP_TIMEOUT');
  assert.equal(res.timedOut, true);
  assert.equal(res.signalAborted, true);
  assert.equal(res.externalServerStopGuaranteed, false);
});

test('HTTP transport handles caller abort, connection close, and late non-cancellable response/rejection', async () => {
  // Caller abort
  const controller = new AbortController();
  const abortPromise = executeCancelableHttpRequest({
    url: 'https://example.invalid/stream',
    timeoutMs: 1000,
    signal: controller.signal,
    fetchImpl: async (_url, { signal }) => {
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('cancelled');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
      });
    }
  });
  setTimeout(() => controller.abort(), 15);
  const abortRes = await abortPromise;
  assert.equal(abortRes.status, 'aborted');
  assert.equal(abortRes.cancelledByCaller, true);

  // Connection closed
  const connRes = await executeCancelableHttpRequest({
    url: 'https://example.invalid/reset',
    timeoutMs: 1000,
    fetchImpl: async () => { throw new Error('socket hang up / ECONNRESET'); }
  });
  assert.equal(connRes.ok, false);
  assert.equal(connRes.status, 'connection_closed');
  assert.equal(connRes.errorCode, 'CONNECTION_CLOSED');

  // Late response from non-cancellable backend cannot alter timeout result
  let lateDone = false;
  const lateRes = await executeCancelableHttpRequest({
    url: 'https://example.invalid/slow',
    timeoutMs: 20,
    fetchImpl: async () => {
      await new Promise(resolve => setTimeout(resolve, 75));
      lateDone = true;
      return { ok: true, status: 200, text: async () => 'late-body' };
    }
  });
  assert.equal(lateRes.status, 'timed_out');
  assert.equal(lateRes.body, null);
  await new Promise(resolve => setTimeout(resolve, 90));
  assert.equal(lateDone, true);
  assert.equal(lateRes.status, 'timed_out');

  // Late rejection from non-cancellable backend produces no unhandled rejection
  const lateErrRes = await executeCancelableHttpRequest({
    url: 'https://example.invalid/slow-err',
    timeoutMs: 15,
    fetchImpl: async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
      throw new Error('late rejection');
    }
  });
  assert.equal(lateErrRes.status, 'timed_out');
  await new Promise(resolve => setTimeout(resolve, 65));

  // Blocks non-HTTPS remote URL and non-GET method
  const httpBlocked = await executeCancelableHttpRequest({ url: 'http://example.invalid/x' });
  assert.equal(httpBlocked.status, 'blocked_url');
  const postBlocked = await executeCancelableHttpRequest({ url: 'https://example.invalid/x', method: 'POST' });
  assert.equal(postBlocked.status, 'blocked_method');
});
