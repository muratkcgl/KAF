/**
 * Uygulama saati. Testlerde zamanı ileri almak için kaydırılabilir; canlıda her zaman gerçek saattir.
 */
let offsetMs = 0;

export function now(): Date {
  return new Date(Date.now() + offsetMs);
}

export function advanceClockForTests(ms: number): void {
  if (process.env.KAF_ENV !== "test") throw new Error("Saat yalnızca testte kaydırılabilir");
  offsetMs += ms;
}

export function resetClockForTests(): void {
  offsetMs = 0;
}
