/** Memoise a pure string→string function with a bounded cache (oldest entry dropped first). */
export function memoizeString(fn, limit = 2000) {
  const cache = new Map();
  return (text) => {
    if (typeof text !== "string") return fn(text);
    const hit = cache.get(text);
    if (hit !== undefined) return hit;
    const out = fn(text);
    if (cache.size >= limit) cache.delete(cache.keys().next().value);
    cache.set(text, out);
    return out;
  };
}
