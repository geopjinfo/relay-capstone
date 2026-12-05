// REQ-593: shifts the worker's wall clock the way a drifting host clock would. Timers and
// performance.now() stay monotonic, as they do on a real host whose clock is wrong.
const skewMs = Number(process.env.RELAY_FAULT_CLOCK_SKEW_MS ?? '0');
if (!Number.isInteger(skewMs) || Math.abs(skewMs) > 3_600_000) {
  throw new Error('RELAY_FAULT_CLOCK_SKEW_MS must be a whole number of ms within one hour');
}
if (skewMs !== 0) {
  const RealDate = Date;
  class SkewedDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(RealDate.now() + skewMs);
      else super(...args);
    }
    static now() {
      return RealDate.now() + skewMs;
    }
  }
  globalThis.Date = SkewedDate;
}
