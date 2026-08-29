/**
 * Script cache shared by EVAL, EVALSHA and SCRIPT.
 *
 * Kept apart from the keyspace, as in Redis: FLUSHDB and FLUSHALL do not touch
 * cached scripts, only SCRIPT FLUSH does.
 */
export interface ScriptCache {
  /** Caches a script body and returns its SHA-1, whether or not it was already present. */
  load(body: string): string;
  /** Returns the cached body for a SHA-1, or null if it was never loaded. */
  get(sha: string): string | null;
  /** Returns 1 or 0 per SHA-1, in the order given. */
  exists(shas: string[]): number[];
  clear(): void;
}

/** Lowercase hex SHA-1 of a script body, matching the digest Redis reports. */
export function sha1Hex(value: string): string {
  return new Bun.CryptoHasher("sha1").update(value, "utf8").digest("hex");
}

/**
 * Lowercase hex SHA-1 of raw bytes. Used by `redis.sha1hex`, which must hash
 * exactly the bytes Lua holds — decoding them to a JS string first would replace
 * any non-UTF-8 sequence with U+FFFD and produce the wrong digest.
 */
export function sha1HexBytes(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha1").update(bytes).digest("hex");
}

export function createScriptCache(): ScriptCache {
  const scripts = new Map<string, string>();

  return {
    load(body) {
      const sha = sha1Hex(body);
      scripts.set(sha, body);
      return sha;
    },

    // Redis matches SHA-1s case-insensitively even though it reports them lowercase.
    get(sha) {
      return scripts.get(sha.toLowerCase()) ?? null;
    },

    exists(shas) {
      return shas.map((sha) => (scripts.has(sha.toLowerCase()) ? 1 : 0));
    },

    clear() {
      scripts.clear();
    },
  };
}
