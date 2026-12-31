export const dollars = (v: bigint) => `${Number(v) / 1e6} test dollars`;
export const zec = (zatoshis: bigint) => (Number(zatoshis) / 1e8).toLocaleString('en', { maximumFractionDigits: 8 });
export const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** "in 3 min", "passed": chain time, which in local mode can run ahead of the clock on the wall. */
export function until(time: bigint, now: bigint): string {
  const seconds = Number(time - now);
  if (seconds <= 0) return 'passed';
  if (seconds < 120) return `in ${seconds} s`;
  if (seconds < 7200) return `in ${Math.round(seconds / 60)} min`;
  if (seconds < 172800) return `in ${Math.round(seconds / 3600)} h`;
  return `in ${Math.round(seconds / 86400)} days`;
}
