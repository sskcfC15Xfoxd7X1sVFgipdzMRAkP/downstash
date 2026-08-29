import { describe, expect, test } from "bun:test";
import { resolveConfig } from "../../src/config.ts";
import { executeCommand } from "../../src/redis/commands.ts";
import { initLuaSandbox, setScriptTimeout } from "../../src/redis/lua.ts";
import { sha1Hex } from "../../src/redis/scripts.ts";
import { createRedisStore } from "../../src/redis/store.ts";

// The Lua engine boots asynchronously (WebAssembly), while executeCommand is
// synchronous. The HTTP layer awaits this for scripting requests; tests calling
// executeCommand directly have to do the same.
await initLuaSandbox();

function fresh() {
  return createRedisStore();
}

function exec(store: ReturnType<typeof fresh>, ...args: string[]) {
  return executeCommand(store, args);
}

/** Runs a script with no KEYS and no ARGV. */
function evalBody(store: ReturnType<typeof fresh>, body: string) {
  return exec(store, "EVAL", body, "0");
}

/** The compare-and-delete release used by distributed locks. */
const RELEASE_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end`;

describe("EVAL lock release script", () => {
  test("matching token deletes the key and returns 1", () => {
    const s = fresh();
    exec(s, "SET", "lock:job", "token-a");
    expect(exec(s, "EVAL", RELEASE_LOCK, "1", "lock:job", "token-a")).toEqual({ result: 1 });
    expect(exec(s, "GET", "lock:job")).toEqual({ result: null });
  });

  test("non-matching token returns 0 and leaves the key", () => {
    const s = fresh();
    exec(s, "SET", "lock:job", "token-a");
    expect(exec(s, "EVAL", RELEASE_LOCK, "1", "lock:job", "token-b")).toEqual({ result: 0 });
    expect(exec(s, "GET", "lock:job")).toEqual({ result: "token-a" });
  });

  test("missing key returns 0", () => {
    const s = fresh();
    expect(exec(s, "EVAL", RELEASE_LOCK, "1", "lock:absent", "token-a")).toEqual({ result: 0 });
  });

  test("acquire with SET NX PX then release round trip", () => {
    const s = fresh();
    expect(exec(s, "SET", "lock:job", "tok", "NX", "PX", "300000")).toEqual({ result: "OK" });
    expect(exec(s, "SET", "lock:job", "other", "NX", "PX", "300000")).toEqual({ result: null });
    expect(exec(s, "EVAL", RELEASE_LOCK, "1", "lock:job", "tok")).toEqual({ result: 1 });
    expect(exec(s, "SET", "lock:job", "other", "NX", "PX", "300000")).toEqual({ result: "OK" });
  });
});

describe("KEYS and ARGV", () => {
  test("are 1-indexed", () => {
    const s = fresh();
    expect(
      exec(s, "EVAL", "return {KEYS[1], KEYS[2], ARGV[1], ARGV[2]}", "2", "k1", "k2", "a1", "a2"),
    ).toEqual({
      result: ["k1", "k2", "a1", "a2"],
    });
  });

  test("index 0 is empty", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return KEYS[0] == nil", "1", "k")).toEqual({ result: 1 });
  });

  test("numkeys=0 puts every trailing element in ARGV", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return {#KEYS, #ARGV, ARGV[1], ARGV[2]}", "0", "a", "b")).toEqual({
      result: [0, 2, "a", "b"],
    });
  });

  test("all arguments may be keys", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return {#KEYS, #ARGV}", "2", "a", "b")).toEqual({ result: [2, 0] });
  });

  test("do not leak between scripts", () => {
    const s = fresh();
    exec(s, "EVAL", "return KEYS[1]", "1", "leaked");
    expect(evalBody(s, "return #KEYS")).toEqual({ result: 0 });
  });
});

describe("Lua to Redis conversion", () => {
  test("number truncates toward zero", () => {
    const s = fresh();
    expect(evalBody(s, "return 3.9")).toEqual({ result: 3 });
    expect(evalBody(s, "return 3.2")).toEqual({ result: 3 });
    // Redis casts to a C long long, which truncates rather than floors.
    expect(evalBody(s, "return -3.9")).toEqual({ result: -3 });
    expect(evalBody(s, "return 7")).toEqual({ result: 7 });
  });

  test("string becomes a bulk string", () => {
    const s = fresh();
    expect(evalBody(s, "return 'hello'")).toEqual({ result: "hello" });
    expect(evalBody(s, "return ''")).toEqual({ result: "" });
  });

  test("true becomes 1", () => {
    const s = fresh();
    expect(evalBody(s, "return true")).toEqual({ result: 1 });
  });

  test("false becomes nil", () => {
    const s = fresh();
    expect(evalBody(s, "return false")).toEqual({ result: null });
  });

  test("nil and no return value become nil", () => {
    const s = fresh();
    expect(evalBody(s, "return nil")).toEqual({ result: null });
    expect(evalBody(s, "return")).toEqual({ result: null });
    expect(evalBody(s, "local x = 1")).toEqual({ result: null });
  });

  test("table becomes an array", () => {
    const s = fresh();
    expect(evalBody(s, "return {1, 2, 3}")).toEqual({ result: [1, 2, 3] });
    expect(evalBody(s, "return {}")).toEqual({ result: [] });
    expect(evalBody(s, "return {'a', 'b'}")).toEqual({ result: ["a", "b"] });
  });

  test("array stops at the first nil element", () => {
    const s = fresh();
    expect(evalBody(s, "return {1, 2, nil, 4}")).toEqual({ result: [1, 2] });
    expect(evalBody(s, "return {nil, 1}")).toEqual({ result: [] });
    expect(evalBody(s, "return {1, false, 3}")).toEqual({ result: [1, null, 3] });
  });

  test("only the array part is returned; string keys are ignored", () => {
    const s = fresh();
    expect(evalBody(s, "return {1, 2, name = 'ignored'}")).toEqual({ result: [1, 2] });
  });

  test("tables nest", () => {
    const s = fresh();
    expect(evalBody(s, "return {1, {2, {3}}, 'x'}")).toEqual({ result: [1, [2, [3]], "x"] });
  });

  test("table with an err field becomes an error reply", () => {
    const s = fresh();
    expect(evalBody(s, "return {err = 'My Error'}")).toEqual({ error: "My Error" });
  });

  test("table with an ok field becomes a status reply", () => {
    const s = fresh();
    expect(evalBody(s, "return {ok = 'FINE'}")).toEqual({ result: "FINE" });
  });

  test("err takes precedence over ok", () => {
    const s = fresh();
    expect(evalBody(s, "return {err = 'boom', ok = 'fine'}")).toEqual({ error: "boom" });
  });

  test("only the first return value is used", () => {
    const s = fresh();
    expect(evalBody(s, "return 1, 2, 3")).toEqual({ result: 1 });
  });

  test("unsupported values become nil", () => {
    const s = fresh();
    expect(evalBody(s, "return function() end")).toEqual({ result: null });
  });

  test("self-referential tables report a depth error instead of hanging", () => {
    const s = fresh();
    // Truncating silently to null would bury the reason 64 levels down.
    expect(evalBody(s, "local t = {} t[1] = t return t")).toEqual({
      error: "ERR reply is too deeply nested",
    });
    expect(
      evalBody(s, "local t = {} local c = t for i = 1, 80 do c[1] = {} c = c[1] end return t"),
    ).toEqual({ error: "ERR reply is too deeply nested" });
    // Nesting within the cap is unaffected.
    expect(evalBody(s, "return {1, {2, {3}}}")).toEqual({ result: [1, [2, [3]]] });
  });
});

describe("Redis to Lua conversion", () => {
  test("integer reply becomes a number", () => {
    const s = fresh();
    expect(evalBody(s, "return type(redis.call('incr', 'n'))")).toEqual({ result: "number" });
    expect(evalBody(s, "return redis.call('incr', 'n')")).toEqual({ result: 2 });
  });

  test("bulk string reply becomes a string", () => {
    const s = fresh();
    exec(s, "SET", "k", "v");
    expect(evalBody(s, "return type(redis.call('get', 'k'))")).toEqual({ result: "string" });
    expect(evalBody(s, "return redis.call('get', 'k')")).toEqual({ result: "v" });
  });

  test("nil reply becomes false, not nil", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.call('get', 'absent') == false")).toEqual({ result: 1 });
    expect(evalBody(s, "return type(redis.call('get', 'absent'))")).toEqual({ result: "boolean" });
    // The distinction matters: `nil` would make this comparison silently true.
    expect(evalBody(s, "return redis.call('get', 'absent') == nil")).toEqual({ result: null });
  });

  test("array reply becomes a 1-indexed table", () => {
    const s = fresh();
    exec(s, "RPUSH", "list", "a", "b", "c");
    expect(
      evalBody(s, "local t = redis.call('lrange', 'list', 0, -1) return {#t, t[1], t[3]}"),
    ).toEqual({
      result: [3, "a", "c"],
    });
  });

  test("array reply containing a nil element", () => {
    const s = fresh();
    exec(s, "SET", "present", "v");
    expect(
      evalBody(
        s,
        "local t = redis.call('mget', 'present', 'absent') return {#t, t[1], tostring(t[2])}",
      ),
    ).toEqual({ result: [2, "v", "false"] });
  });

  test("status reply becomes a table with an ok field", () => {
    const s = fresh();
    expect(evalBody(s, "return type(redis.call('set', 'k', 'v'))")).toEqual({ result: "table" });
    expect(evalBody(s, "return redis.call('set', 'k', 'v').ok")).toEqual({ result: "OK" });
    expect(evalBody(s, "return redis.call('ping').ok")).toEqual({ result: "PONG" });
  });

  test("SET with GET returns a bulk string, not a status", () => {
    const s = fresh();
    exec(s, "SET", "k", "old");
    expect(evalBody(s, "return type(redis.call('set', 'k', 'new', 'GET'))")).toEqual({
      result: "string",
    });
  });

  test("error reply becomes a table with an err field via pcall", () => {
    const s = fresh();
    expect(evalBody(s, "return type(redis.pcall('NOSUCHCOMMAND'))")).toEqual({ result: "table" });
    expect(evalBody(s, "return redis.pcall('NOSUCHCOMMAND').err")).toEqual({
      result: "ERR unknown command 'NOSUCHCOMMAND'",
    });
  });

  test("numeric arguments are stringified for the command layer", () => {
    const s = fresh();
    expect(evalBody(s, "redis.call('set', 'n', 42) return redis.call('get', 'n')")).toEqual({
      result: "42",
    });
  });
});

describe("the redis library", () => {
  test("redis.call raises on a command error, aborting the script", () => {
    const s = fresh();
    expect(evalBody(s, "redis.call('NOSUCHCOMMAND') return 'unreachable'")).toEqual({
      error: "ERR unknown command 'NOSUCHCOMMAND'",
    });
  });

  test("redis.pcall returns the error so the script can continue", () => {
    const s = fresh();
    expect(evalBody(s, "local r = redis.pcall('NOSUCHCOMMAND') return 'survived'")).toEqual({
      result: "survived",
    });
  });

  test("a raised redis.call error is catchable with pcall", () => {
    const s = fresh();
    // Redis's pcall unwraps the {err = ...} table, so the script sees a string.
    expect(
      evalBody(s, "local ok, e = pcall(function() redis.call('NOSUCHCOMMAND') end) return e"),
    ).toEqual({ result: "ERR unknown command 'NOSUCHCOMMAND'" });
  });

  test("WRONGTYPE surfaces as an error", () => {
    const s = fresh();
    exec(s, "RPUSH", "list", "a");
    expect(evalBody(s, "return redis.call('get', 'list')")).toEqual({
      error: "WRONGTYPE Operation against a key holding the wrong kind of value",
    });
  });

  test("redis.error_reply produces an error reply", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.error_reply('MYERR something failed')")).toEqual({
      error: "MYERR something failed",
    });
  });

  test("redis.status_reply produces a status reply", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.status_reply('ALLGOOD')")).toEqual({ result: "ALLGOOD" });
  });

  test("error_reply and status_reply report a bad argument by returning, not raising", () => {
    const s = fresh();
    // Redis hands the error back as a value so the script can inspect it, and the
    // message carries an error code like every other Redis error.
    expect(evalBody(s, "return redis.error_reply(123).err")).toEqual({
      result: "ERR wrong number or type of arguments",
    });
    expect(evalBody(s, "local r = redis.status_reply(123) return r.err")).toEqual({
      result: "ERR wrong number or type of arguments",
    });
  });

  test("every redis lib error carries an error code", () => {
    const s = fresh();
    for (const body of [
      "return redis.call()",
      "return redis.call('get', {})",
      "return redis.call('EVAL', 'return 1', '0')",
      "return redis.sha1hex({})",
    ]) {
      const result = evalBody(s, body) as { error: string };
      expect(result.error).toStartWith("ERR ");
    }
  });

  test("redis.sha1hex digests raw bytes, not a decoded string", () => {
    const s = fresh();
    // Lua strings are byte strings; decoding to JS first would hash U+FFFD instead
    // of the byte itself. Digests cross-checked against shasum.
    expect(evalBody(s, "return redis.sha1hex(string.char(255))")).toEqual({
      result: "85e53271e14006f0265921d02d4d736cdc580b0b",
    });
    expect(evalBody(s, "return redis.sha1hex(string.char(99,97,102,195,169))")).toEqual({
      result: "f424452a9673918c6f09b0cdd35b20be8e6ae7d7",
    });
    expect(evalBody(s, "return redis.sha1hex('')")).toEqual({
      result: "da39a3ee5e6b4b0d3255bfef95601890afd80709",
    });
  });

  test("redis.sha1hex matches the script cache digest", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.sha1hex('return 1')")).toEqual({
      result: sha1Hex("return 1"),
    });
  });

  test("redis.log is accepted and discarded", () => {
    const s = fresh();
    expect(evalBody(s, "redis.log(redis.LOG_WARNING, 'hi') return 'ok'")).toEqual({ result: "ok" });
  });

  test("the table is also exposed as server", () => {
    const s = fresh();
    expect(evalBody(s, "return server.call('ping').ok")).toEqual({ result: "PONG" });
    // An alias, so it must be the identical table rather than a second copy.
    expect(evalBody(s, "return redis == server")).toEqual({ result: 1 });
    expect(evalBody(s, "server.call = 1")).toEqual({
      error: "ERR user_script:1: Attempt to modify a readonly table",
    });
  });

  test("redis.replicate_commands reports true", () => {
    const s = fresh();
    // Redis 7 always uses effects replication; scripts call this defensively.
    expect(evalBody(s, "return redis.replicate_commands()")).toEqual({ result: 1 });
  });

  test("scripting commands are refused from inside a script", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.call('EVAL', 'return 1', '0')")).toEqual({
      error: "ERR This Redis command is not allowed from script",
    });
  });

  test("non-string, non-number arguments are rejected", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.call('get', {})")).toEqual({
      error: "ERR Lua redis lib command arguments must be strings or integers",
    });
  });

  test("redis.call needs at least one argument", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.call()")).toEqual({
      error: "ERR Please specify at least one argument for this redis lib call",
    });
  });
});

describe("script errors", () => {
  test("a syntax error is reported without running anything", () => {
    const s = fresh();
    const result = evalBody(s, "this is not lua");
    expect(result).toHaveProperty("error");
    expect((result as { error: string }).error).toStartWith("ERR Error compiling script");
  });

  test("a runtime error becomes an error reply", () => {
    const s = fresh();
    const result = evalBody(s, "error('kaboom')");
    expect((result as { error: string }).error).toContain("kaboom");
  });

  test("errors raised as tables keep their message verbatim", () => {
    const s = fresh();
    expect(evalBody(s, "error({err = 'CUSTOM failed'})")).toEqual({ error: "CUSTOM failed" });
  });

  test("a table error with no string err reports an unknown error", () => {
    const s = fresh();
    expect(evalBody(s, "error({})")).toEqual({ error: "ERR unknown error" });
  });

  test("a non-string err field degrades to an empty array, as in Redis", () => {
    const s = fresh();
    expect(evalBody(s, "return {err = 42}")).toEqual({ result: [] });
    expect(evalBody(s, "return {ok = 42}")).toEqual({ result: [] });
  });

  test("newlines in err and ok replies become spaces", () => {
    const s = fresh();
    // RESP status and error lines are single-line, so each CR and LF becomes a space.
    expect(evalBody(s, "return {err = 'a\\r\\nb'}")).toEqual({ error: "a  b" });
    expect(evalBody(s, "return {ok = 'a\\nb'}")).toEqual({ result: "a b" });
  });

  test("a bad script leaves the engine usable", () => {
    const s = fresh();
    evalBody(s, "error('first')");
    evalBody(s, "this is not lua");
    evalBody(s, "return redis.call('NOSUCHCOMMAND')");
    expect(evalBody(s, "return 'still alive'")).toEqual({ result: "still alive" });
  });

  test("scripts cannot create globals", () => {
    const s = fresh();
    const result = evalBody(s, "leaked = 1 return leaked");
    expect((result as { error: string }).error).toContain(
      "Script attempted to create global variable 'leaked'",
    );
  });

  test("scripts cannot reach the filesystem", () => {
    const s = fresh();
    expect(evalBody(s, "return io.open('/etc/passwd')")).toEqual({
      error: "ERR user_script:1: Script attempted to access nonexistent global variable 'io'",
    });
  });

  test("a runaway script is aborted rather than wedging the server", () => {
    const s = fresh();
    setScriptTimeout(150);
    try {
      const result = evalBody(s, "while true do end");
      expect((result as { error: string }).error).toContain("exceeded maximum execution time");
      expect(evalBody(s, "return 'alive'")).toEqual({ result: "alive" });
    } finally {
      setScriptTimeout(0);
    }
  });

  test.each([
    ["a plain loop", "while true do end"],
    ["a loop wrapping pcall", "while true do pcall(function() while true do end end) end"],
    [
      "a loop wrapping xpcall",
      "while true do xpcall(function() while true do end end, function(e) return e end) end",
    ],
    [
      "a loop wrapping coroutine.resume",
      "while true do local c = coroutine.create(function() while true do end end) coroutine.resume(c) end",
    ],
    [
      "nested pcall",
      "pcall(function() while true do pcall(function() while true do end end) end end)",
    ],
    [
      "a pcall inside a metamethod",
      "local t = setmetatable({}, {__index = function() while true do pcall(function() while true do end end) end end}) return t.x",
    ],
    [
      "a pcall inside a gsub callback",
      "while true do pcall(function() ('aaaa'):gsub('a', function() while true do end end) end) end",
    ],
    [
      "an xpcall message handler that loops",
      "xpcall(function() while true do end end, function(e) while true do end end)",
    ],
    [
      "a to-be-closed variable",
      "while true do pcall(function() local x <close> = setmetatable({}, {__close = function() end}) while true do end end) end",
    ],
  ])("the deadline cannot be swallowed by %s", (_name, body) => {
    // The deadline arrives as an ordinary Lua error, so every construct that can
    // absorb an error has to rethrow once the budget is spent.
    const s = fresh();
    setScriptTimeout(150);
    try {
      expect(evalBody(s, body)).toEqual({
        error: "ERR Script exceeded maximum execution time",
      });
      expect(evalBody(s, "return 'alive'")).toEqual({ result: "alive" });
    } finally {
      setScriptTimeout(0);
    }
  });

  test("a script that recurses without bound is aborted", () => {
    const s = fresh();
    setScriptTimeout(150);
    try {
      const result = evalBody(s, "local function f() return f() + 1 end return f()") as {
        error: string;
      };
      expect(result.error).toStartWith("ERR ");
      expect(evalBody(s, "return 'alive'")).toEqual({ result: "alive" });
    } finally {
      setScriptTimeout(0);
    }
  });
});

describe("sandbox isolation", () => {
  // One Lua engine serves every script, so anything a script can mutate would
  // otherwise leak into every script that follows it.
  test("a script cannot redefine a standard library function", () => {
    const s = fresh();
    expect(evalBody(s, "return string.rep('a', 3)")).toEqual({ result: "aaa" });
    expect(evalBody(s, "string.rep = function() return 'poisoned' end")).toEqual({
      error: "ERR user_script:1: Attempt to modify a readonly table",
    });
    expect(evalBody(s, "return string.rep('a', 3)")).toEqual({ result: "aaa" });
  });

  test("a script cannot redefine redis.call", () => {
    const s = fresh();
    expect(evalBody(s, "redis.call = function() return 'hijacked' end")).toEqual({
      error: "ERR user_script:1: Attempt to modify a readonly table",
    });
    expect(evalBody(s, "return redis.call('ping').ok")).toEqual({ result: "PONG" });
  });

  test("a script cannot remove another library function", () => {
    const s = fresh();
    evalBody(s, "table.insert = nil");
    expect(evalBody(s, "local t = {} table.insert(t, 'v') return t[1]")).toEqual({ result: "v" });
  });

  test("a script cannot strip the environment protection", () => {
    const s = fresh();
    expect(evalBody(s, "setmetatable(_G, nil)")).toEqual({
      error: "ERR user_script:1: cannot change a protected metatable",
    });
    expect(evalBody(s, "leaked = 1")).toEqual({
      error: "ERR user_script:1: Script attempted to create global variable 'leaked'",
    });
  });

  test("rawset cannot reach a shared table", () => {
    const s = fresh();
    expect(evalBody(s, "rawset(string, 'rep', nil)")).toEqual({
      error: "ERR user_script:1: Attempt to modify a readonly table",
    });
    expect(evalBody(s, "return string.rep('a', 2)")).toEqual({ result: "aa" });
  });

  test("the real globals table cannot be reached through _G", () => {
    const s = fresh();
    // _G names the script's own environment. It is computed by __index rather than
    // stored, so it cannot be rawset away to expose the real globals behind it.
    expect(evalBody(s, "return _G._G == _G")).toEqual({ result: 1 });
    expect(evalBody(s, "return _G._G._G == _G")).toEqual({ result: 1 });
    expect(evalBody(s, 'rawset(_G, "_G", nil)')).toEqual({
      error: "ERR user_script:1: Attempt to modify a readonly table",
    });
    expect(evalBody(s, 'rawset(_G, "anything", 1)')).toEqual({
      error: "ERR user_script:1: Attempt to modify a readonly table",
    });
    expect(evalBody(s, "setmetatable(_G, {})")).toEqual({
      error: "ERR user_script:1: cannot change a protected metatable",
    });
  });

  test("a script cannot poison a later script through _G", () => {
    const s = fresh();
    evalBody(
      s,
      'pcall(function() rawset(_G, "_G", nil) end) ' +
        'pcall(function() local g = _G._G g.leaked = 1 g.string = {} end) return "a"',
    );
    expect(evalBody(s, "return string.rep('y', 2)")).toEqual({ result: "yy" });
    expect(evalBody(s, "return leaked")).toEqual({
      error: "ERR user_script:1: Script attempted to access nonexistent global variable 'leaked'",
    });
  });

  test("a __gc finalizer cannot be installed", () => {
    const s = fresh();
    // Finalizers run during collection, where Lua disables hooks, so a looping
    // one would be immune to the execution deadline.
    const result = evalBody(s, "return setmetatable({}, {__gc = function() end})") as {
      error: string;
    };
    expect(result.error).toContain("__gc metamethod");
  });

  test("setmetatable otherwise behaves normally", () => {
    const s = fresh();
    expect(
      evalBody(s, "local t = setmetatable({}, {__index = function() return 42 end}) return t.x"),
    ).toEqual({ result: 42 });
    expect(evalBody(s, "return type(setmetatable({}, nil))")).toEqual({ result: "table" });
  });

  test("rawset still works on a script's own tables", () => {
    const s = fresh();
    expect(evalBody(s, "local t = {} rawset(t, 'k', 'v') return t.k")).toEqual({ result: "v" });
  });

  test("rawset cannot write a global at all", () => {
    const s = fresh();
    // The environment is sealed, so raw writes to it are refused outright rather
    // than being allowed and then discarded with the environment.
    expect(evalBody(s, "rawset(_G, 'sneaky', 1)")).toEqual({
      error: "ERR user_script:1: Attempt to modify a readonly table",
    });
    expect(evalBody(s, "return sneaky")).toEqual({
      error: "ERR user_script:1: Script attempted to access nonexistent global variable 'sneaky'",
    });
  });

  test("load and loadstring are unavailable", () => {
    const s = fresh();
    // A chunk compiled by load() gets the REAL globals table as its _ENV, not the
    // caller's, so leaving it in place would sidestep the per-script environment.
    expect(evalBody(s, "return load('return 1')()")).toEqual({
      error: "ERR user_script:1: Script attempted to access nonexistent global variable 'load'",
    });
    expect(evalBody(s, "return loadstring('return 1')()")).toEqual({
      error:
        "ERR user_script:1: Script attempted to access nonexistent global variable 'loadstring'",
    });
    expect(evalBody(s, "return redis.call('ping').ok")).toEqual({ result: "PONG" });
  });

  test("the string metatable cannot be repointed", () => {
    const s = fresh();
    const result = evalBody(s, "getmetatable('').__index = {} return 'ok'") as { error: string };
    expect(result.error).toContain("attempt to index a boolean value");
    expect(evalBody(s, "return ('ab'):upper()")).toEqual({ result: "AB" });
  });
});

describe("numkeys validation", () => {
  test("rejects a non-numeric numkeys", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return 1", "abc")).toEqual({
      error: "ERR value is not an integer or out of range",
    });
  });

  test("rejects a fractional numkeys", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return 1", "1.5", "k")).toEqual({
      error: "ERR value is not an integer or out of range",
    });
  });

  test("rejects a negative numkeys", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return 1", "-1")).toEqual({
      error: "ERR value is not an integer or out of range",
    });
  });

  test("rejects numkeys greater than the supplied arguments", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return 1", "3", "k")).toEqual({
      error: "ERR Number of keys can't be greater than number of args",
    });
    expect(exec(s, "EVAL", "return 1", "1")).toEqual({
      error: "ERR Number of keys can't be greater than number of args",
    });
  });

  test("EVAL requires a script and numkeys", () => {
    const s = fresh();
    expect(exec(s, "EVAL", "return 1")).toEqual({
      error: "ERR wrong number of arguments for 'eval' command",
    });
  });

  test("numkeys is validated before the sha is looked up", () => {
    const s = fresh();
    expect(exec(s, "EVALSHA", "0".repeat(40), "bad")).toEqual({
      error: "ERR value is not an integer or out of range",
    });
  });
});

describe("SCRIPT and the script cache", () => {
  test("SCRIPT LOAD returns the lowercase hex SHA-1", () => {
    const s = fresh();
    const result = exec(s, "SCRIPT", "LOAD", "return 42");
    expect(result).toEqual({ result: sha1Hex("return 42") });
    expect((result as { result: string }).result).toMatch(/^[0-9a-f]{40}$/);
  });

  test("SCRIPT LOAD then EVALSHA round trips", () => {
    const s = fresh();
    const sha = (exec(s, "SCRIPT", "LOAD", "return ARGV[1]") as { result: string }).result;
    expect(exec(s, "EVALSHA", sha, "0", "payload")).toEqual({ result: "payload" });
  });

  test("EVALSHA accepts an uppercase sha", () => {
    const s = fresh();
    const sha = (exec(s, "SCRIPT", "LOAD", "return 42") as { result: string }).result;
    expect(exec(s, "EVALSHA", sha.toUpperCase(), "0")).toEqual({ result: 42 });
  });

  test("EVALSHA on an unknown sha returns NOSCRIPT", () => {
    const s = fresh();
    expect(exec(s, "EVALSHA", "a".repeat(40), "0")).toEqual({
      error: "NOSCRIPT No matching script. Please use EVAL.",
    });
  });

  test("EVAL populates the cache", () => {
    const s = fresh();
    exec(s, "EVAL", "return 'cached'", "0");
    expect(exec(s, "EVALSHA", sha1Hex("return 'cached'"), "0")).toEqual({ result: "cached" });
  });

  test("SCRIPT LOAD is idempotent", () => {
    const s = fresh();
    const first = exec(s, "SCRIPT", "LOAD", "return 1");
    expect(exec(s, "SCRIPT", "LOAD", "return 1")).toEqual(first);
  });

  test("SCRIPT EXISTS reports 0 or 1 per sha, in order", () => {
    const s = fresh();
    const sha = (exec(s, "SCRIPT", "LOAD", "return 1") as { result: string }).result;
    expect(exec(s, "SCRIPT", "EXISTS", sha)).toEqual({ result: [1] });
    expect(exec(s, "SCRIPT", "EXISTS", "b".repeat(40), sha, "c".repeat(40))).toEqual({
      result: [0, 1, 0],
    });
    expect(exec(s, "SCRIPT", "EXISTS")).toEqual({
      error: "ERR wrong number of arguments for 'script|exists' command",
    });
  });

  test("SCRIPT FLUSH clears the cache", () => {
    const s = fresh();
    const sha = (exec(s, "SCRIPT", "LOAD", "return 1") as { result: string }).result;
    expect(exec(s, "SCRIPT", "FLUSH")).toEqual({ result: "OK" });
    expect(exec(s, "SCRIPT", "EXISTS", sha)).toEqual({ result: [0] });
    expect(exec(s, "EVALSHA", sha, "0")).toEqual({
      error: "NOSCRIPT No matching script. Please use EVAL.",
    });
  });

  test("SCRIPT FLUSH accepts SYNC and ASYNC", () => {
    const s = fresh();
    expect(exec(s, "SCRIPT", "FLUSH", "ASYNC")).toEqual({ result: "OK" });
    expect(exec(s, "SCRIPT", "FLUSH", "SYNC")).toEqual({ result: "OK" });
    expect(exec(s, "SCRIPT", "FLUSH", "MAYBE")).toEqual({
      error: "ERR SCRIPT FLUSH only support SYNC|ASYNC option",
    });
  });

  test("FLUSHALL leaves the script cache alone", () => {
    const s = fresh();
    const sha = (exec(s, "SCRIPT", "LOAD", "return 1") as { result: string }).result;
    exec(s, "FLUSHALL");
    expect(exec(s, "SCRIPT", "EXISTS", sha)).toEqual({ result: [1] });
  });

  test("the cache is per store", () => {
    const a = fresh();
    const b = fresh();
    const sha = (exec(a, "SCRIPT", "LOAD", "return 1") as { result: string }).result;
    expect(exec(b, "SCRIPT", "EXISTS", sha)).toEqual({ result: [0] });
  });

  test("SCRIPT rejects unknown subcommands", () => {
    const s = fresh();
    expect(exec(s, "SCRIPT", "KILL")).toEqual({
      error: "ERR unknown subcommand 'KILL'. Try SCRIPT HELP.",
    });
  });

  test("EVAL does not cache a script that fails to compile", () => {
    const s = fresh();
    const body = "this is not lua";
    const result = exec(s, "EVAL", body, "0");
    expect((result as { error: string }).error).toStartWith("ERR Error compiling script");
    // Redis caches on a successful compile, so the script must stay unknown.
    expect(exec(s, "SCRIPT", "EXISTS", sha1Hex(body))).toEqual({ result: [0] });
    expect(exec(s, "EVALSHA", sha1Hex(body), "0")).toEqual({
      error: "NOSCRIPT No matching script. Please use EVAL.",
    });
  });

  test("EVAL still caches a script that compiles but fails at runtime", () => {
    const s = fresh();
    const body = "return redis.call('NOSUCHCOMMAND')";
    exec(s, "EVAL", body, "0");
    expect(exec(s, "SCRIPT", "EXISTS", sha1Hex(body))).toEqual({ result: [1] });
  });

  test("SCRIPT LOAD rejects a script that does not compile", () => {
    const s = fresh();
    const result = exec(s, "SCRIPT", "LOAD", "this is not lua");
    expect((result as { error: string }).error).toStartWith("ERR Error compiling script");
    expect(exec(s, "SCRIPT", "EXISTS", sha1Hex("this is not lua"))).toEqual({ result: [0] });
  });

  test("SCRIPT LOAD requires exactly one script", () => {
    const s = fresh();
    expect(exec(s, "SCRIPT", "LOAD")).toEqual({
      error: "ERR wrong number of arguments for 'script|load' command",
    });
  });

  test("commands are case insensitive", () => {
    const s = fresh();
    expect(exec(s, "eval", "return 1", "0")).toEqual({ result: 1 });
    expect(exec(s, "script", "load", "return 1")).toEqual({ result: sha1Hex("return 1") });
  });
});

describe("script execution semantics", () => {
  test("writes made by a script are visible immediately after it", () => {
    const s = fresh();
    exec(s, "EVAL", "redis.call('set', KEYS[1], ARGV[1])", "1", "written", "value");
    expect(exec(s, "GET", "written")).toEqual({ result: "value" });
  });

  test("a script observes its own writes within the same body", () => {
    const s = fresh();
    expect(evalBody(s, "redis.call('set', 'k', 'one') return redis.call('get', 'k')")).toEqual({
      result: "one",
    });
  });

  test("many redis.call round trips in one script", () => {
    const s = fresh();
    expect(
      evalBody(
        s,
        "for i = 1, 100 do redis.call('rpush', 'big', i) end return redis.call('llen', 'big')",
      ),
    ).toEqual({ result: 100 });
  });

  test("repeated evals do not leak Lua stack slots", () => {
    const s = fresh();
    for (let i = 0; i < 500; i++) {
      expect(evalBody(s, "return {1, {2}, 'x'}")).toEqual({ result: [1, [2], "x"] });
    }
  });

  test("values with multi-byte characters round trip", () => {
    const s = fresh();
    expect(
      exec(
        s,
        "EVAL",
        "redis.call('set', KEYS[1], ARGV[1]) return redis.call('get', KEYS[1])",
        "1",
        "k",
        "héllo",
      ),
    ).toEqual({
      result: "héllo",
    });
  });

  test("values with embedded NUL bytes round trip", () => {
    const s = fresh();
    const value = `a${String.fromCharCode(0)}b`;
    expect(exec(s, "EVAL", "return ARGV[1]", "0", value)).toEqual({ result: value });
    expect(exec(s, "EVAL", "return #ARGV[1]", "0", value)).toEqual({ result: 3 });
  });
});

describe("status versus bulk reply reconstruction", () => {
  // downstash's command layer collapses status and bulk replies to a JS string, so
  // the RESP type is recovered from the command name. Every row of that table needs
  // a test; `expr` is a Lua expression evaluating to the reply under test.
  test.each([
    ["SET", "redis.call('set', 'k', 'v')", "OK"],
    ["MSET", "redis.call('mset', 'a', '1', 'b', '2')", "OK"],
    ["HMSET", "redis.call('hmset', 'h', 'f', 'v')", "OK"],
    ["SETEX", "redis.call('setex', 'k', 10, 'v')", "OK"],
    ["PSETEX", "redis.call('psetex', 'k', 10000, 'v')", "OK"],
    [
      "RENAME",
      "(function() redis.call('set','a','1') return redis.call('rename','a','b') end)()",
      "OK",
    ],
    ["FLUSHDB", "redis.call('flushdb')", "OK"],
    ["FLUSHALL", "redis.call('flushall')", "OK"],
    ["PING", "redis.call('ping')", "PONG"],
    [
      "TYPE",
      "(function() redis.call('set','k','v') return redis.call('type','k') end)()",
      "string",
    ],
    [
      "LSET",
      "(function() redis.call('rpush','l','a') return redis.call('lset','l',0,'b') end)()",
      "OK",
    ],
    [
      "LTRIM",
      "(function() redis.call('rpush','m','a') return redis.call('ltrim','m',0,0) end)()",
      "OK",
    ],
  ])("%s replies as a status table", (_name, expr, expected) => {
    const s = fresh();
    expect(evalBody(s, `local r = ${expr} return type(r)`)).toEqual({ result: "table" });
    expect(evalBody(s, `local r = ${expr} return r.ok`)).toEqual({ result: expected });
  });

  test.each([
    ["GET", "(function() redis.call('set','k','v') return redis.call('get','k') end)()", "v"],
    ["ECHO", "redis.call('echo', 'hi')", "hi"],
    ["PING with a message", "redis.call('ping', 'hi')", "hi"],
    [
      "ZSCORE",
      "(function() redis.call('zadd','z',1,'m') return redis.call('zscore','z','m') end)()",
      "1",
    ],
    ["INCRBYFLOAT", "redis.call('incrbyfloat', 'f', '1.5')", "1.5"],
  ])("%s replies as a bulk string", (_name, expr, expected) => {
    // Evaluated once: some of these commands are not idempotent.
    const s = fresh();
    expect(evalBody(s, `local r = ${expr} return {type(r), r}`)).toEqual({
      result: ["string", expected],
    });
  });

  test("only SET's options are scanned for the GET flag", () => {
    const s = fresh();
    // A key or a value that happens to spell GET is not the GET option.
    expect(evalBody(s, "return redis.call('set', 'GET', 'v').ok")).toEqual({ result: "OK" });
    expect(evalBody(s, "return redis.call('set', 'k', 'GET').ok")).toEqual({ result: "OK" });
    expect(
      evalBody(s, "redis.call('set','k2','old') return type(redis.call('set','k2','new','GET'))"),
    ).toEqual({ result: "string" });
  });

  test("SCAN's cursor is a bulk string, not a status", () => {
    const s = fresh();
    expect(evalBody(s, "return type(redis.call('scan', 0)[1])")).toEqual({ result: "string" });
  });
});

describe("commands refused inside scripts", () => {
  test.each(["EVAL", "EVALSHA", "SCRIPT", "FUNCTION", "FCALL", "FCALL_RO"])(
    "%s is not allowed from a script",
    (command) => {
      const s = fresh();
      expect(evalBody(s, `return redis.call('${command}')`)).toEqual({
        error: "ERR This Redis command is not allowed from script",
      });
    },
  );

  test("the check is case insensitive", () => {
    const s = fresh();
    expect(evalBody(s, "return redis.call('eval', 'return 1', '0')")).toEqual({
      error: "ERR This Redis command is not allowed from script",
    });
  });
});

describe("removed globals", () => {
  test.each(["io", "package", "require", "dofile", "loadfile", "load", "loadstring", "debug"])(
    "%s is unavailable",
    (name) => {
      const s = fresh();
      expect(evalBody(s, `return ${name}`)).toEqual({
        error: `ERR user_script:1: Script attempted to access nonexistent global variable '${name}'`,
      });
    },
  );

  test("os keeps only time and clock", () => {
    const s = fresh();
    expect(evalBody(s, "return type(os.time)")).toEqual({ result: "function" });
    expect(evalBody(s, "return type(os.clock)")).toEqual({ result: "function" });
    expect(evalBody(s, "return tostring(os.execute)")).toEqual({ result: "nil" });
    expect(evalBody(s, "return tostring(os.getenv)")).toEqual({ result: "nil" });
    expect(evalBody(s, "return tostring(os.remove)")).toEqual({ result: "nil" });
  });

  test("the libraries scripts do need are present", () => {
    const s = fresh();
    for (const name of ["string", "table", "math", "coroutine", "utf8", "redis", "server"]) {
      expect(evalBody(s, `return type(${name})`)).toEqual({ result: "table" });
    }
  });
});

describe("EVALSHA and SCRIPT arity", () => {
  test("EVALSHA requires a sha and numkeys", () => {
    const s = fresh();
    expect(exec(s, "EVALSHA", "a".repeat(40))).toEqual({
      error: "ERR wrong number of arguments for 'evalsha' command",
    });
  });

  test("SCRIPT requires a subcommand", () => {
    const s = fresh();
    expect(exec(s, "SCRIPT")).toEqual({
      error: "ERR wrong number of arguments for 'script' command",
    });
  });

  test("SCRIPT LOAD rejects extra arguments", () => {
    const s = fresh();
    expect(exec(s, "SCRIPT", "LOAD", "return 1", "extra")).toEqual({
      error: "ERR wrong number of arguments for 'script|load' command",
    });
  });

  test("the unknown subcommand echoes the caller's casing", () => {
    const s = fresh();
    expect(exec(s, "SCRIPT", "WeIrD")).toEqual({
      error: "ERR unknown subcommand 'WeIrD'. Try SCRIPT HELP.",
    });
  });

  test.each([
    ["a leading plus", "+1"],
    ["leading zeros", "007"],
    ["surrounding space", " 1"],
    ["hex", "0x1"],
    ["exponent notation", "1e3"],
    ["an empty string", ""],
    ["negative zero", "-0"],
  ])("numkeys rejects %s", (_name, numkeys) => {
    // Matches Redis's string2ll, which accepts none of these.
    const s = fresh();
    expect(exec(s, "EVAL", "return 1", numkeys, "k")).toEqual({
      error: "ERR value is not an integer or out of range",
    });
  });
});

describe("script timeout configuration", () => {
  test("resolveConfig reads DOWNSTASH_SCRIPT_TIMEOUT_MS", () => {
    expect(resolveConfig({}, {}).scriptTimeoutMs).toBe(5000);
    expect(resolveConfig({}, { DOWNSTASH_SCRIPT_TIMEOUT_MS: "1234" }).scriptTimeoutMs).toBe(1234);
    expect(resolveConfig({}, { DOWNSTASH_SCRIPT_TIMEOUT_MS: "nonsense" }).scriptTimeoutMs).toBe(
      5000,
    );
  });

  test("an explicit override beats the environment", () => {
    expect(
      resolveConfig({ scriptTimeoutMs: 99 }, { DOWNSTASH_SCRIPT_TIMEOUT_MS: "1234" })
        .scriptTimeoutMs,
    ).toBe(99);
  });

  test("setScriptTimeout takes effect and a non-positive value restores the default", () => {
    const s = fresh();
    setScriptTimeout(120);
    try {
      const started = Date.now();
      expect(evalBody(s, "while true do end")).toEqual({
        error: "ERR Script exceeded maximum execution time",
      });
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      setScriptTimeout(0);
    }
    // Back to the 5s default, so a brief script is unaffected.
    expect(evalBody(s, "for i = 1, 100000 do end return 'done'")).toEqual({ result: "done" });
  });
});

describe("wrapper semantics match stock Lua", () => {
  test("a killed script always reports the timeout, not an error of its choosing", () => {
    const s = fresh();
    setScriptTimeout(150);
    try {
      // Rethrowing the in-flight error would let a script mask the kill.
      expect(evalBody(s, 'while true do pcall(function() error("MYFAKE") end) end')).toEqual({
        error: "ERR Script exceeded maximum execution time",
      });
    } finally {
      setScriptTimeout(0);
    }
  });

  test("xpcall still type-checks its message handler", () => {
    const s = fresh();
    // Asserted as a substring: "return xpcall(...)" is a tail call, so Lua has no
    // caller frame left to attach a source position to.
    const result = evalBody(s, "return xpcall(function() return 1 end, nil)") as { error: string };
    expect(result.error).toContain("bad argument #2 to 'xpcall' (function expected, got nil)");
    expect(evalBody(s, "local ok = xpcall(function() return 1 end, 42) return ok")).toHaveProperty(
      "error",
    );
    expect(
      evalBody(
        s,
        'local ok, v = xpcall(function() error("e") end, function(m) return "H" end) return v',
      ),
    ).toEqual({ result: "H" });
  });

  test("rawset still requires three arguments", () => {
    const s = fresh();
    expect(evalBody(s, 'local t = {} rawset(t, "k") return 1')).toEqual({
      error: "ERR user_script:1: wrong number of arguments to 'rawset'",
    });
    expect(evalBody(s, 'local t = {} rawset(t, "k", "v") return t.k')).toEqual({ result: "v" });
  });

  test("pcall still forwards multiple return values and arguments", () => {
    const s = fresh();
    expect(evalBody(s, "return {pcall(function(a, b) return a, b, a + b end, 2, 3)}")).toEqual({
      result: [1, 2, 3, 5],
    });
    expect(evalBody(s, "return {pcall(function() end)}")).toEqual({ result: [1] });
    expect(evalBody(s, "return select('#', pcall(function() return 1, 2, 3 end))")).toEqual({
      result: 4,
    });
  });

  test("coroutine.resume still forwards values both ways", () => {
    const s = fresh();
    expect(
      evalBody(
        s,
        "local c = coroutine.create(function(a) local b = coroutine.yield(a + 1) return b * 2 end) " +
          "local _, x = coroutine.resume(c, 1) local _, y = coroutine.resume(c, 10) return {x, y}",
      ),
    ).toEqual({ result: [2, 20] });
  });

  test("setmetatable returns the table", () => {
    const s = fresh();
    expect(evalBody(s, "local t = {} return setmetatable(t, {}) == t")).toEqual({ result: 1 });
  });
});

describe("Redis 7 error and pcall compatibility", () => {
  test("pcall hands back the error string, not the raw table", () => {
    const s = fresh();
    // Redis replaces the global pcall so the near-universal
    // "if not ok then ... .. err" idiom works; a table would fail to concatenate.
    expect(
      evalBody(s, "local ok, e = pcall(function() redis.call('NOPE') end) return type(e)"),
    ).toEqual({ result: "string" });
    expect(
      evalBody(s, "local ok, e = pcall(function() redis.call('NOPE') end) return 'caught: ' .. e"),
    ).toEqual({ result: "caught: ERR unknown command 'NOPE'" });
    expect(
      evalBody(s, "local ok, e = pcall(function() error({err = 'CUSTOM x'}) end) return type(e)"),
    ).toEqual({ result: "string" });
    expect(
      evalBody(s, "local ok, e = pcall(function() error('plain') end) return type(e)"),
    ).toEqual({
      result: "string",
    });
  });

  test("redis.error_reply normalises the error code", () => {
    const s = fresh();
    // Verified against a Redis 7.2-compatible server.
    expect(evalBody(s, "return redis.error_reply('Whoops')")).toEqual({ error: "ERR Whoops" });
    expect(evalBody(s, "return redis.error_reply('-Whoops')")).toEqual({ error: "ERR Whoops" });
    expect(evalBody(s, "return redis.error_reply('MYERR bad thing')")).toEqual({
      error: "MYERR bad thing",
    });
    expect(evalBody(s, "return redis.error_reply(42)")).toEqual({
      error: "ERR wrong number or type of arguments",
    });
    expect(evalBody(s, "return redis.status_reply(42)")).toEqual({
      error: "ERR wrong number or type of arguments",
    });
    expect(evalBody(s, "return redis.status_reply('FINE')")).toEqual({ result: "FINE" });
  });

  test("setmetatable and redis.sha1hex check their arity", () => {
    const s = fresh();
    expect(evalBody(s, "local t = {} setmetatable(t) return 1")).toEqual({
      error: "ERR user_script:1: bad argument #2 to 'setmetatable' (nil or table expected)",
    });
    expect(evalBody(s, "return type(setmetatable({}, nil))")).toEqual({ result: "table" });
    expect(evalBody(s, "return redis.sha1hex()")).toEqual({
      error: "ERR wrong number or type of arguments",
    });
    expect(evalBody(s, "return redis.sha1hex('a', 'b')")).toEqual({
      error: "ERR wrong number or type of arguments",
    });
  });

  test("non-finite numbers stay integers", () => {
    const s = fresh();
    // Redis's C cast is undefined for inf/nan; 0 keeps the reply an integer.
    expect(evalBody(s, "return 1/0")).toEqual({ result: 0 });
    expect(evalBody(s, "return 0/0")).toEqual({ result: 0 });
    expect(evalBody(s, "return -3.9")).toEqual({ result: -3 });
  });
});
