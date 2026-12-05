// REQ-593: shifts the worker's wall clock the way a drifting host clock would. Timers and
// performance.now() stay monotonic, as they do on a real host whose clock is wrong.
const skewMs = Number(process.env.RELAY_FAULT_CLOCK_SKEW_MS ?? '0');
if (!Number.isInteger(skewMs) || Math.abs(skewMs) > 3_600_000) {
  throw new Error('RELAY_FAULT_CLOCK_SKEW_MS must be a whole number of ms within one hour');
}
if (skewMs !== 0) {
  const RealDate = Date;
  const now = () => RealDate.now() + skewMs;
  // A Proxy rather than a subclass, so `Date()` still returns a string and Dates that Node
  // builds internally still pass `instanceof Date`.
  globalThis.Date = new Proxy(RealDate, {
    construct: (target, args, newTarget) =>
      Reflect.construct(target, args.length === 0 ? [now()] : args, newTarget),
    apply: () => new RealDate(now()).toString(),
    get: (target, key, receiver) => (key === 'now' ? now : Reflect.get(target, key, receiver)),
  });
}
