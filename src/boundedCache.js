// A small in-memory cache with a hard size limit: past `limit` entries the
// least recently used are dropped. Used for the per-process caches in
// inbox.js and shopifyCustomers.js so none of them can grow without bound.

const DEFAULT_LIMIT = 500;

function boundedCache(limit = DEFAULT_LIMIT) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("boundedCache needs a positive integer limit");
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    has: (key) => map.has(key),
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      while (map.size > limit) map.delete(map.keys().next().value);
    },
    delete: (key) => map.delete(key),
    clear: () => map.clear(),
    get size() {
      return map.size;
    },
  };
}

module.exports = { boundedCache, DEFAULT_LIMIT };
