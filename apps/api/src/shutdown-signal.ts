/**
 * Aborts once the api has drained its requests and is closing its resources (REQ-073), so an
 * outbound call no request owns (a connection check, a Stripe meter event) ends with the process
 * instead of holding the pool open until its own timeout.
 */
const controller = new AbortController();

export const shutdownSignal: AbortSignal = controller.signal;

export function abortOutbound(): void {
  controller.abort(new Error('the api is shutting down'));
}
