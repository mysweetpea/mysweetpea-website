/* Single-flight promise dedupe that is safe under the Workers
   handle_cross_request_promise_resolution compat flag.

   A promise created by one request can only settle in that request. If the
   request ends first (client aborted, hung-request cancel), a later request
   awaiting the shared promise rejects with "This promise was created by a
   request that has since ended, so it can never settle." — flight() drops the
   dead entry and redoes the work in the calling request instead.

   Shared with test-worker.mjs so the retry can be exercised directly. */
const flights = new Map();

export function flight(key, produce) {
  const existing = flights.get(key);
  if (existing) {
    return existing.catch(() => {
      if (flights.get(key) === existing) flights.delete(key);
      return flight(key, produce);
    });
  }
  const pending = produce().finally(() => { if (flights.get(key) === pending) flights.delete(key); });
  flights.set(key, pending);
  return pending;
}
