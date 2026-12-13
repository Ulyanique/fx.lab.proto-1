/** One shared requestAnimationFrame loop for all small UI widgets (sparklines etc.); idle when unused. */
type Fn = (now: number) => void;
const subs = new Set<Fn>();
let raf = 0;

const tick = (now: number) => {
  raf = subs.size ? requestAnimationFrame(tick) : 0;
  subs.forEach((f) => f(now));
};

export function onFrame(fn: Fn): () => void {
  subs.add(fn);
  if (!raf) raf = requestAnimationFrame(tick);
  return () => { subs.delete(fn); };
}
