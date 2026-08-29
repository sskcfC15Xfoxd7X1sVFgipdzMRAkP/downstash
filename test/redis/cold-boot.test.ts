import { describe, expect, test } from "bun:test";

/**
 * The Lua engine is a module singleton, so once any test file has booted it every
 * later file inherits a warm one — which is exactly the state production is never
 * in. These tests run in a fresh subprocess so the lazy boot performed by the HTTP
 * layer is the thing actually under test.
 */
function runInFreshProcess(source: string): Promise<string> {
  return Bun.$`bun -e ${source}`.text();
}

const HARNESS = `
import { openDb } from "${import.meta.dir}/../../src/db.ts";
import { createLogger } from "${import.meta.dir}/../../src/logger.ts";
import { createRedisStore } from "${import.meta.dir}/../../src/redis/store.ts";
import { createServer } from "${import.meta.dir}/../../src/server.ts";
const app = createServer({
  db: openDb(":memory:"),
  logger: createLogger("error"),
  redisStore: createRedisStore(),
  redisToken: "t",
});
const post = (path, body) =>
  app.fetch(new Request("http://d" + path, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify(body),
  })).then((r) => r.json());
`;

describe("lazy engine boot in the HTTP layer", () => {
  test("a single EVAL boots the engine on demand", async () => {
    const out = await runInFreshProcess(
      `${HARNESS}\nconsole.log(JSON.stringify(await post("/", ["EVAL", "return ARGV[1]", "0", "hi"])));`,
    );
    expect(JSON.parse(out.trim())).toEqual({ result: "hi" });
  }, 30_000);

  test("concurrent EVALs during boot all resolve correctly", async () => {
    const out = await runInFreshProcess(
      `${HARNESS}
const rs = await Promise.all(Array.from({ length: 50 }, (_, i) =>
  post("/", ["EVAL", "return tonumber(ARGV[1]) * 2", "0", String(i)])));
console.log(JSON.stringify(rs.every((r, i) => r.result === i * 2)));`,
    );
    expect(out.trim()).toBe("true");
  }, 30_000);

  test("a pipeline containing EVAL boots the engine", async () => {
    const out = await runInFreshProcess(
      `${HARNESS}
console.log(JSON.stringify(await post("/pipeline", [
  ["SET", "a", "1"],
  ["EVAL", "return redis.call('get', KEYS[1])", "1", "a"],
  ["PING"],
])));`,
    );
    expect(JSON.parse(out.trim())).toEqual([{ result: "OK" }, { result: "1" }, { result: "PONG" }]);
  }, 30_000);

  test("multi-exec containing EVALSHA boots the engine", async () => {
    const out = await runInFreshProcess(
      `${HARNESS}
const { result: sha } = await post("/", ["SCRIPT", "LOAD", "return 7"]);
console.log(JSON.stringify(await post("/multi-exec", [["EVALSHA", sha, "0"]])));`,
    );
    expect(JSON.parse(out.trim())).toEqual([{ result: 7 }]);
  }, 30_000);

  test("a URL-path EVAL boots the engine", async () => {
    const out = await runInFreshProcess(
      `${HARNESS}
const res = await app.fetch(new Request("http://d/eval/" + encodeURIComponent("return 5") + "/0", {
  headers: { authorization: "Bearer t" },
}));
console.log(JSON.stringify(await res.json()));`,
    );
    expect(JSON.parse(out.trim())).toEqual({ result: 5 });
  }, 30_000);
});
