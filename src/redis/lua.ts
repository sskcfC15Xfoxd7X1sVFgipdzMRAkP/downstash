import { LUA_REGISTRYINDEX, LuaFactory, LuaType } from "wasmoon";
import type LuaWasm from "wasmoon/dist/luawasm";
import type { RedisResult } from "./commands.ts";
import { sha1HexBytes } from "./scripts.ts";

/**
 * Lua 5.4 sandbox backing EVAL/EVALSHA, built on wasmoon.
 *
 * Everything here talks to the raw Lua C API rather than wasmoon's high-level
 * JS<->Lua converter: the converter turns JS arrays into userdata proxies (so
 * `#t` and `ipairs` misbehave) and cannot express the Redis reply distinctions
 * we need (status vs bulk string, nil vs false). Driving the C API directly is
 * more code but is the only way to match Redis's conversion rules exactly.
 *
 * Script bodies run inside a single synchronous `lua_pcallk`, so a script never
 * yields to the event loop part-way through and always observes a consistent
 * snapshot of the store.
 */

/** Dispatches one Redis command on behalf of `redis.call` / `redis.pcall`. */
export type ScriptDispatch = (args: string[]) => RedisResult;

/** `LUA_RIDX_GLOBALS`: registry slot holding the globals table. */
const REGISTRY_GLOBALS = 2;
/** `LUA_MASKCOUNT`: fire the debug hook every N VM instructions. */
const MASK_COUNT = 8;
/** VM instructions between execution-deadline checks. */
const HOOK_INTERVAL = 10_000;
const LUA_OK = 0;
/** Bytes in a wasm32 `size_t`, used for `lua_tolstring`'s length out-param. */
const SIZE_T_BYTES = 4;
/** Wall-clock budget for a single script, so a runaway loop cannot wedge the server. */
const DEFAULT_TIMEOUT_MS = 5_000;
/** Guards against unbounded recursion on deeply nested or self-referential tables. */
const MAX_REPLY_DEPTH = 64;
/** Raised by the debug hook; swapped for a friendly message before it reaches the client. */
const TIMEOUT_SENTINEL = "__downstash_script_timeout__";

/** Scripting commands are refused inside scripts, as they are on real Redis. */
const BLOCKED_IN_SCRIPTS = new Set(["EVAL", "EVALSHA", "SCRIPT", "FUNCTION", "FCALL", "FCALL_RO"]);

/**
 * Lua source evaluated once per engine to lock down the sandbox. Standard libraries
 * are opened wholesale by wasmoon, so the unsafe ones are removed here instead;
 * `os` keeps only the two members real Redis exposes.
 *
 * `load`/`loadstring` go too: a chunk they compile gets the real globals table as
 * its `_ENV` rather than the caller's, which would sidestep the per-script
 * environment entirely. Redis does not need to remove them because its globals
 * table is genuinely read-only.
 */
const SANDBOX_PRELUDE = `
local time, clock = os.time, os.clock
os = { time = time, clock = clock }
io = nil
package = nil
require = nil
dofile = nil
loadfile = nil
load = nil
loadstring = nil
print = nil
debug = nil
`;

/**
 * Locks the sandbox down once its globals are in place, and returns the metatable
 * that every per-script environment shares.
 *
 * One Lua engine serves every script, so anything a script can mutate leaks into
 * the next one. Redis solves this with a patched Lua that has genuinely read-only
 * tables. Stock Lua 5.4 has no such flag, and a plain `__newindex` guard is not
 * enough on its own — that metamethod fires only for *absent* keys, so
 * `string.rep = f` would sail straight through. Two mechanisms cover it:
 *
 *   - Each library is replaced by an **empty** proxy table whose `__index` reaches
 *     the real library and whose `__newindex` always errors. Because the proxy holds
 *     no keys of its own, every write is intercepted, existing names included.
 *   - Every script runs with a fresh, empty `_ENV` (see {@link pushScriptEnv}), so
 *     assignments never reach a table that outlives the script.
 *
 * `__metatable` keeps the guards from being unpicked with `setmetatable`, and
 * `rawset` is wrapped because raw access is the one path `__newindex` cannot see.
 */
const SANDBOX_LOCKDOWN = `
local rawset_, rawget_ = rawset, rawget
local setmetatable_, getmetatable_ = setmetatable, getmetatable
local error_, tostring_, type_ = error, tostring, type
local G = _G
local protected = {}

local function readonly()
  error_("Attempt to modify a readonly table", 2)
end

local function freeze(real)
  if type_(real) ~= "table" then return real end
  local proxy = setmetatable_({}, {
    __index = real,
    __newindex = readonly,
    __metatable = false,
  })
  protected[proxy] = true
  return proxy
end

-- The execution deadline is delivered as an ordinary Lua error, which pcall,
-- xpcall and coroutine.resume would otherwise absorb -- letting
-- "while true do pcall(f) end" spin forever and wedge the single-threaded server.
-- Each is wrapped to rethrow once the deadline has passed.
local expired = rawget_(G, "__downstash_expired")
local pack, unpack_ = table.pack, table.unpack
local function rethrowIfExpired(r)
  if not r[1] and expired() then error_("${TIMEOUT_SENTINEL}", 0) end
  return unpack_(r, 1, r.n)
end

local pcall_, xpcall_ = pcall, xpcall
-- Redis overrides the global pcall so a caught {err = "..."} table arrives as a
-- plain string; scripts everywhere rely on concatenating or matching that value.
rawset_(G, "pcall", function(...)
  local r = pack(pcall_(...))
  if not r[1] and type_(r[2]) == "table" then
    local message = rawget_(r[2], "err")
    if type_(message) == "string" then r[2] = message end
  end
  return rethrowIfExpired(r)
end)
-- xpcall needs more than a rethrow: its message handler runs inside the debug
-- hook's dynamic extent, where Lua has hooks disabled, so a handler that loops
-- forever can never be interrupted. Once the deadline has passed the handler is
-- bypassed entirely and the error propagates untouched.
rawset_(G, "xpcall", function(f, handler, ...)
  if type_(handler) ~= "function" then
    error_("bad argument #2 to 'xpcall' (function expected, got " .. type_(handler) .. ")", 2)
  end
  local guarded = function(err)
    if expired() then return err end
    return handler(err)
  end
  return rethrowIfExpired(pack(xpcall_(f, guarded, ...)))
end)

local co = rawget_(G, "coroutine")
if type_(co) == "table" then
  local resume_ = co.resume
  co.resume = function(...) return rethrowIfExpired(pack(resume_(...))) end
end
rawset_(G, "__downstash_expired", nil)

local libraries = { "string", "table", "math", "os", "coroutine", "utf8", "redis" }
for i = 1, #libraries do
  local name = libraries[i]
  local real = rawget_(G, name)
  if type_(real) == "table" then rawset_(G, name, freeze(real)) end
end
-- "server" is an alias, so it must be the very same table as "redis".
rawset_(G, "server", rawget_(G, "redis"))

-- Shared by every string value, and its __index is the real string library.
-- Sealing it stops "":gsub-style access from reaching around the proxy.
local stringMeta = getmetatable_("")
if type_(stringMeta) == "table" then
  stringMeta.__metatable = false
  setmetatable_(stringMeta, { __newindex = readonly, __metatable = false })
end

-- A __gc finalizer runs during collection, where Lua has hooks disabled, so one
-- that loops can never be interrupted by the deadline. Lua 5.4 only marks a table
-- for finalization if __gc is present when setmetatable is called, so refusing it
-- there is enough. Stricter than Redis, which hangs on this too.
local setmeta_ = setmetatable
rawset_(G, "setmetatable", function(...)
  if select("#", ...) < 2 then
    error_("bad argument #2 to 'setmetatable' (nil or table expected)", 2)
  end
  local t, mt = ...
  if type_(mt) == "table" and rawget_(mt, "__gc") ~= nil then
    error_("Attempt to set a __gc metamethod, which is not allowed in scripts", 2)
  end
  -- Checked here rather than left to setmetatable so the error blames the calling
  -- script instead of this chunk. A false metatable is a sealed one.
  if getmetatable_(t) == false then
    error_("cannot change a protected metatable", 2)
  end
  return setmeta_(t, mt)
end)

protected[G] = true
rawset_(G, "rawset", function(...)
  if select("#", ...) ~= 3 then error_("wrong number of arguments to 'rawset'", 2) end
  local t, key, value = ...
  -- Raised here rather than via readonly() so level 2 blames the calling script.
  -- A false metatable marks a sealed table: the proxies above, and every
  -- per-script environment, which must not be able to drop its own shadow keys.
  if protected[t] or getmetatable_(t) == false then
    error_("Attempt to modify a readonly table", 2)
  end
  return rawset_(t, key, value)
end)

-- Lua base installs realG._G = realG. That self-reference is the one handle a
-- script could grab on the real globals table, so it goes.
rawset_(G, "_G", nil)
-- Backstop: realG is unreachable now, but seal it anyway so a future hole cannot
-- turn into a write. __newindex only covers absent keys, hence the layers above.
setmeta_(G, { __newindex = readonly, __metatable = false })

-- The metatable shared by every per-script environment. Reads fall through to the
-- real globals; writes and unknown reads raise the errors Redis raises.
return {
  __index = function(env, name)
    -- Computed, not stored: a stored _G could be rawset away, and the fallthrough
    -- below would then hand back the real globals table.
    if name == "_G" then return env end
    local value = rawget_(G, name)
    if value == nil then
      error_("Script attempted to access nonexistent global variable '" .. tostring_(name) .. "'", 2)
    end
    return value
  end,
  __newindex = function(_, name)
    error_("Script attempted to create global variable '" .. tostring_(name) .. "'", 2)
  end,
  __metatable = false,
}
`;

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

/** `module._lua_tolstring` is not in wasmoon's typings; only the cwrapped (lossy) form is. */
interface RawStringReader {
  _lua_tolstring(state: number, index: number, lengthOut: number): number;
}

interface Sandbox {
  api: LuaWasm;
  state: number;
  /** Registry ref for the metatable shared by every per-script `_ENV`. */
  envMetaRef: number;
}

let sandbox: Sandbox | null = null;
let sandboxPromise: Promise<Sandbox> | null = null;

/** Set for the duration of one script; `redis.call` reads it to reach the store. */
let activeDispatch: ScriptDispatch | null = null;
/** Current per-script wall-clock budget, overridable via {@link setScriptTimeout}. */
let scriptTimeoutMs = DEFAULT_TIMEOUT_MS;
/** Wall-clock deadline for the running script, read by the debug hook. */
let deadline: number | null = null;

/**
 * Boots the Lua engine. Idempotent, and safe to call concurrently. Callers must
 * await this before any EVAL reaches {@link runScript}, which is synchronous.
 */
export function initLuaSandbox(): Promise<void> {
  if (!sandboxPromise) {
    sandboxPromise = createSandbox().catch((error) => {
      sandboxPromise = null;
      throw error;
    });
  }
  return sandboxPromise.then(() => undefined);
}

/**
 * Throws away the current engine so the next {@link initLuaSandbox} builds a fresh
 * one. Used when the interpreter is left in a state that cannot be reasoned about.
 */
function discardSandbox(): void {
  sandbox = null;
  sandboxPromise = null;
}

/**
 * Sets the wall-clock budget a single script may consume before it is aborted.
 * Non-positive values restore the default.
 */
export function setScriptTimeout(ms: number): void {
  scriptTimeoutMs = ms > 0 ? ms : DEFAULT_TIMEOUT_MS;
}

async function createSandbox(): Promise<Sandbox> {
  const engine = await new LuaFactory().createEngine({
    openStandardLibs: true,
    injectObjects: false,
  });
  const api = engine.global.lua;
  const state = engine.global.address;

  runPrelude(api, state, SANDBOX_PRELUDE, 0);
  installRedisTable(api, state);
  installTimeoutHook(api, state);
  installExpiryProbe(api, state);

  // The lockdown chunk returns the environment metatable; anchor it in the
  // registry so scripts can never name it.
  runPrelude(api, state, SANDBOX_LOCKDOWN, 1);
  const envMetaRef = api.luaL_ref(state, LUA_REGISTRYINDEX);
  api.lua_settop(state, 0);

  sandbox = { api, state, envMetaRef };
  return sandbox;
}

function runPrelude(api: LuaWasm, state: number, source: string, results: number): void {
  if (
    api.luaL_loadstring(state, source) !== LUA_OK ||
    api.lua_pcallk(state, 0, results, 0, 0, null) !== LUA_OK
  ) {
    const message = readString(api, state, -1);
    api.lua_settop(state, 0);
    throw new Error(`failed to initialise Lua sandbox: ${message}`);
  }
}

/**
 * Aborts a script that outruns its wall-clock budget. Count hooks only fire
 * between Lua VM instructions, so this never interrupts a host callback.
 */
function installTimeoutHook(api: LuaWasm, state: number): void {
  const hook = api.module.addFunction((hookState: number) => {
    if (hasExpired()) {
      pushString(api, hookState, TIMEOUT_SENTINEL);
      api.lua_error(hookState);
    }
  }, "vii");
  api.lua_sethook(state, hook, MASK_COUNT, HOOK_INTERVAL);
}

function hasExpired(): boolean {
  return deadline !== null && Date.now() > deadline;
}

/**
 * Publishes the expiry check to Lua as `__downstash_expired`, which
 * {@link SANDBOX_LOCKDOWN} captures and then deletes from the globals table.
 */
function installExpiryProbe(api: LuaWasm, state: number): void {
  const probe = api.module.addFunction((calledState: number) => {
    api.lua_settop(calledState, 0);
    api.lua_pushboolean(calledState, hasExpired() ? 1 : 0);
    return 1;
  }, "ii");
  api.lua_rawgeti(state, LUA_REGISTRYINDEX, BigInt(REGISTRY_GLOBALS));
  pushString(api, state, "__downstash_expired");
  api.lua_pushcclosure(state, probe, 0);
  api.lua_rawset(state, -3);
  api.lua_settop(state, 0);
}

// ---------------------------------------------------------------------------
// String marshalling
// ---------------------------------------------------------------------------

/**
 * Pushes a JS string as Lua string bytes. Uses `lua_pushlstring` with an explicit
 * length so embedded NUL bytes survive; `lua_pushstring` would truncate at the first.
 */
function pushString(api: LuaWasm, state: number, value: string): void {
  const bytes = ENCODER.encode(value);
  const pointer = api.module._malloc(bytes.length + 1);
  // A null pointer would otherwise be written to as address 0, corrupting the heap.
  if (pointer === 0) throw new Error("out of memory allocating a Lua string");
  try {
    api.module.HEAPU8.set(bytes, pointer);
    api.module.HEAPU8[pointer + bytes.length] = 0;
    api.lua_pushlstring(state, pointer, bytes.length);
  } finally {
    api.module._free(pointer);
  }
}

/**
 * Reads a Lua string at `index` as bytes. wasmoon's cwrapped `lua_tolstring`
 * decodes via emscripten's `UTF8ToString`, which stops at the first NUL, so the
 * raw export is called instead and the heap sliced by the reported length.
 */
/**
 * Reads a Lua string at `index` as raw bytes, copied out of the wasm heap.
 *
 * Lua strings are byte strings, so anything that must be byte-exact reads them
 * here rather than through {@link readString}, whose UTF-8 decode replaces
 * invalid sequences with U+FFFD.
 */
function readBytes(api: LuaWasm, state: number, index: number): Uint8Array {
  const lengthOut = api.module._malloc(SIZE_T_BYTES);
  if (lengthOut === 0) throw new Error("out of memory reading a Lua string");
  try {
    api.module.setValue(lengthOut, 0, "i32");
    const raw = api.module as unknown as RawStringReader;
    const pointer = raw._lua_tolstring(state, index, lengthOut);
    if (pointer === 0) return new Uint8Array(0);
    const length = api.module.getValue(lengthOut, "i32");
    return api.module.HEAPU8.slice(pointer, pointer + length);
  } finally {
    api.module._free(lengthOut);
  }
}

function readString(api: LuaWasm, state: number, index: number): string {
  const lengthOut = api.module._malloc(SIZE_T_BYTES);
  if (lengthOut === 0) throw new Error("out of memory reading a Lua string");
  try {
    api.module.setValue(lengthOut, 0, "i32");
    const raw = api.module as unknown as RawStringReader;
    const pointer = raw._lua_tolstring(state, index, lengthOut);
    if (pointer === 0) return "";
    const length = api.module.getValue(lengthOut, "i32");
    return DECODER.decode(api.module.HEAPU8.subarray(pointer, pointer + length));
  } finally {
    api.module._free(lengthOut);
  }
}

// ---------------------------------------------------------------------------
// Redis reply -> Lua value
// ---------------------------------------------------------------------------

/**
 * A Redis reply with its RESP type made explicit. The command layer returns
 * plain JS values, which cannot distinguish a `+OK` status from a `$2\r\nOK`
 * bulk string — a distinction Lua scripts can observe.
 */
type Reply =
  | { kind: "nil" }
  | { kind: "integer"; value: number }
  | { kind: "bulk"; value: string }
  | { kind: "status"; value: string }
  | { kind: "array"; items: Reply[] };

/**
 * Commands whose successful reply is a RESP simple status rather than a bulk
 * string, and therefore reaches Lua as `{ok = "..."}`. The command layer collapses
 * both to a JS string, so the distinction is reconstructed from the command name.
 */
function repliesWithStatus(command: string, args: string[]): boolean {
  switch (command) {
    // `SET key value GET` returns the previous value: a bulk string, not a status.
    // Only the options are scanned; a key or value that happens to be "GET" is not a flag.
    case "SET":
      return !args.slice(2).some((arg) => arg.toUpperCase() === "GET");
    // `PING message` echoes the message as a bulk string.
    case "PING":
      return args.length === 0;
    case "MSET":
    case "HMSET":
    case "SETEX":
    case "PSETEX":
    case "LSET":
    case "LTRIM":
    case "RENAME":
    case "FLUSHDB":
    case "FLUSHALL":
    case "TYPE":
      return true;
    default:
      return false;
  }
}

function classifyReply(value: unknown, isStatus: boolean): Reply {
  if (value === null || value === undefined) return { kind: "nil" };
  if (typeof value === "number") return { kind: "integer", value };
  if (typeof value === "boolean") return value ? { kind: "integer", value: 1 } : { kind: "nil" };
  if (typeof value === "string") return { kind: isStatus ? "status" : "bulk", value };
  if (Array.isArray(value)) {
    // Only a top-level reply can be a status; array elements never are.
    return { kind: "array", items: value.map((item) => classifyReply(item, false)) };
  }
  return { kind: "nil" };
}

/** Pushes one Redis reply onto the Lua stack, applying the Redis -> Lua conversion table. */
function pushReply(api: LuaWasm, state: number, reply: Reply): void {
  switch (reply.kind) {
    // A nil reply becomes `false`, not `nil`, so comparisons against a missing
    // key stay well-defined (`redis.call("get", k) == ARGV[1]`).
    case "nil":
      api.lua_pushboolean(state, 0);
      return;
    case "integer":
      api.lua_pushinteger(state, BigInt(Math.trunc(reply.value)));
      return;
    case "bulk":
      pushString(api, state, reply.value);
      return;
    case "status":
      api.lua_createtable(state, 0, 1);
      pushString(api, state, reply.value);
      api.lua_setfield(state, -2, "ok");
      return;
    case "array": {
      api.lua_createtable(state, reply.items.length, 0);
      reply.items.forEach((item, offset) => {
        pushReply(api, state, item);
        api.lua_rawseti(state, -2, BigInt(offset + 1));
      });
      return;
    }
  }
}

/** Pushes a Redis error as the `{err = "..."}` table Lua scripts expect. */
function pushError(api: LuaWasm, state: number, message: string): void {
  api.lua_createtable(state, 0, 1);
  pushString(api, state, message);
  api.lua_setfield(state, -2, "err");
}

// ---------------------------------------------------------------------------
// Lua value -> Redis reply
// ---------------------------------------------------------------------------

/** A converted Lua value: either a reply payload, or an error the script raised. */
type Converted = { error: string } | { value: unknown };

/**
 * Converts the Lua value at `index` using Redis's Lua -> reply rules: numbers
 * truncate toward zero, `false`/`nil` become null, `true` becomes 1, and a table
 * becomes an array that stops at its first nil element.
 */
function luaToReply(api: LuaWasm, state: number, index: number, depth: number): Converted {
  const absolute = api.lua_absindex(state, index);
  switch (api.lua_type(state, absolute)) {
    case LuaType.Nil:
    case LuaType.None:
      return { value: null };
    case LuaType.Boolean:
      return { value: api.lua_toboolean(state, absolute) ? 1 : null };
    // `(long long)` in Redis truncates toward zero, so -3.9 becomes -3, not -4.
    // inf and nan have no integer form and Redis's cast is undefined for them;
    // 0 keeps the reply an integer instead of degrading it to a null.
    case LuaType.Number: {
      const number = Math.trunc(api.lua_tonumberx(state, absolute, null));
      return { value: Number.isFinite(number) ? number : 0 };
    }
    case LuaType.String:
      return { value: readString(api, state, absolute) };
    case LuaType.Table:
      return tableToReply(api, state, absolute, depth);
    default:
      return { value: null };
  }
}

function tableToReply(api: LuaWasm, state: number, index: number, depth: number): Converted {
  // Thrown rather than returned: a returned error nested inside an array is
  // flattened to a string, which would bury the reason at depth 64.
  // executeCommand turns this into the reply.
  if (depth >= MAX_REPLY_DEPTH) throw new Error("ERR reply is too deeply nested");
  if (api.lua_checkstack(state, 4) === 0) return { error: "ERR reply is too deeply nested" };

  // Redis checks `err` before `ok`, and uses raw access so a metatable cannot
  // fabricate either field.
  const err = rawFieldAsString(api, state, index, "err");
  if (err !== null) return { error: err };
  const ok = rawFieldAsString(api, state, index, "ok");
  if (ok !== null) return { value: ok };

  const items: unknown[] = [];
  for (let position = 1; ; position++) {
    const type = api.lua_rawgeti(state, index, BigInt(position));
    if (type === LuaType.Nil || type === LuaType.None) {
      api.lua_settop(state, api.lua_gettop(state) - 1);
      break;
    }
    const converted = luaToReply(api, state, -1, depth + 1);
    api.lua_settop(state, api.lua_gettop(state) - 1);
    // Redis has no JSON representation for an error nested inside an array, so
    // the message is flattened to a string; only a top-level error stays an error.
    items.push("error" in converted ? converted.error : converted.value);
  }
  return { value: items };
}

/** Raw-reads `field` from the table at `index`, returning its string value or null. */
function rawFieldAsString(
  api: LuaWasm,
  state: number,
  index: number,
  field: string,
): string | null {
  pushString(api, state, field);
  const type = api.lua_rawget(state, index);
  const value = type === LuaType.String ? readString(api, state, -1) : null;
  api.lua_settop(state, api.lua_gettop(state) - 1);
  // Redis replaces each CR and each LF with a single space: error and status
  // replies are single-line in RESP. "\r\n" therefore becomes two spaces.
  return value === null ? null : value.replace(/[\r\n]/g, " ");
}

// ---------------------------------------------------------------------------
// The `redis` table
// ---------------------------------------------------------------------------

function installRedisTable(api: LuaWasm, state: number): void {
  api.lua_createtable(state, 0, 8);

  setClosure(api, state, "call", (calledState) => redisCall(api, calledState, true));
  setClosure(api, state, "pcall", (calledState) => redisCall(api, calledState, false));
  setClosure(api, state, "error_reply", (calledState) => replyConstructor(api, calledState, "err"));
  setClosure(api, state, "status_reply", (calledState) => replyConstructor(api, calledState, "ok"));
  setClosure(api, state, "sha1hex", (calledState) => redisSha1Hex(api, calledState));
  // Accepted and discarded: downstash has no Redis log to write to.
  setClosure(api, state, "log", () => 0);
  // Redis 7 always uses effects replication, so this reports true and does nothing.
  setClosure(api, state, "replicate_commands", (calledState) => {
    api.lua_settop(calledState, 0);
    api.lua_pushboolean(calledState, 1);
    return 1;
  });

  setIntegerField(api, state, "LOG_DEBUG", 0);
  setIntegerField(api, state, "LOG_VERBOSE", 1);
  setIntegerField(api, state, "LOG_NOTICE", 2);
  setIntegerField(api, state, "LOG_WARNING", 3);

  setGlobal(api, state, "redis");

  // Redis exposes the same table under both names.
  api.lua_rawgeti(state, LUA_REGISTRYINDEX, BigInt(REGISTRY_GLOBALS));
  pushString(api, state, "server");
  pushString(api, state, "redis");
  api.lua_rawget(state, -3);
  api.lua_rawset(state, -3);
  api.lua_settop(state, 0);
}

/** Registers a host function as a field of the table on top of the stack. */
function setClosure(
  api: LuaWasm,
  state: number,
  name: string,
  handler: (calledState: number) => number,
): void {
  const pointer = api.module.addFunction(handler, "ii");
  pushString(api, state, name);
  api.lua_pushcclosure(state, pointer, 0);
  api.lua_rawset(state, -3);
}

function setIntegerField(api: LuaWasm, state: number, name: string, value: number): void {
  pushString(api, state, name);
  api.lua_pushinteger(state, BigInt(value));
  api.lua_rawset(state, -3);
}

/**
 * Assigns a global with `lua_rawset`, bypassing the `__newindex` guard installed
 * by {@link GLOBAL_PROTECTION}.
 */
function setGlobal(api: LuaWasm, state: number, name: string): void {
  api.lua_rawgeti(state, LUA_REGISTRYINDEX, BigInt(REGISTRY_GLOBALS));
  pushString(api, state, name);
  // Move the value (pushed before this call) above the key.
  api.lua_pushvalue(state, -3);
  api.lua_rawset(state, -3);
  api.lua_settop(state, 0);
}

/**
 * Raises a Lua error carrying `{err = message}`. Never returns: `lua_error`
 * unwinds to the nearest `pcall`, or to the host's `lua_pcallk`.
 */
function raise(api: LuaWasm, state: number, message: string): number {
  pushError(api, state, message);
  return api.lua_error(state);
}

/**
 * Backs `redis.call` and `redis.pcall`. On a command error, `call` raises so the
 * script aborts, while `pcall` returns the `{err = ...}` table for the script to inspect.
 */
function redisCall(api: LuaWasm, state: number, raiseOnError: boolean): number {
  const argCount = api.lua_gettop(state);
  if (argCount < 1) {
    return raise(api, state, "ERR Please specify at least one argument for this redis lib call");
  }

  const args: string[] = [];
  for (let position = 1; position <= argCount; position++) {
    const type = api.lua_type(state, position);
    if (type === LuaType.String) {
      args.push(readString(api, state, position));
    } else if (type === LuaType.Number) {
      // Redis stringifies numeric arguments; integers must not gain a ".0" suffix.
      args.push(String(api.lua_tonumberx(state, position, null)));
    } else {
      return raise(api, state, "ERR Lua redis lib command arguments must be strings or integers");
    }
  }

  const command = args[0]!.toUpperCase();
  if (BLOCKED_IN_SCRIPTS.has(command)) {
    return raise(api, state, "ERR This Redis command is not allowed from script");
  }
  if (!activeDispatch) {
    return raise(api, state, "ERR redis.call is only available inside a script");
  }

  let outcome: RedisResult;
  try {
    outcome = activeDispatch(args);
  } catch (error) {
    outcome = { error: `ERR ${(error as Error).message}` };
  }

  api.lua_settop(state, 0);
  if ("error" in outcome) {
    if (raiseOnError) return raise(api, state, outcome.error);
    pushError(api, state, outcome.error);
    return 1;
  }

  pushReply(api, state, classifyReply(outcome.result, repliesWithStatus(command, args.slice(1))));
  return 1;
}

/** Backs `redis.error_reply` and `redis.status_reply`, which wrap a string in a one-field table. */
/**
 * Applies Redis's error-code normalisation: a leading RESP sigil is dropped, and a
 * message with no space gains an `ERR ` code, so every error reply carries one.
 */
function normaliseErrorCode(message: string): string {
  const stripped = message.startsWith("-") ? message.slice(1) : message;
  return stripped.includes(" ") ? stripped : `ERR ${stripped}`;
}

function replyConstructor(api: LuaWasm, state: number, field: string): number {
  if (api.lua_type(state, 1) !== LuaType.String) {
    // Redis returns this as a value rather than raising, so the script can inspect it.
    api.lua_settop(state, 0);
    pushError(api, state, "ERR wrong number or type of arguments");
    return 1;
  }
  const raw = readString(api, state, 1);
  const message = field === "err" ? normaliseErrorCode(raw) : raw;
  api.lua_settop(state, 0);
  api.lua_createtable(state, 0, 1);
  pushString(api, state, message);
  api.lua_setfield(state, -2, field);
  return 1;
}

function redisSha1Hex(api: LuaWasm, state: number): number {
  const type = api.lua_type(state, 1);
  if (api.lua_gettop(state) !== 1 || (type !== LuaType.String && type !== LuaType.Number)) {
    return raise(api, state, "ERR wrong number or type of arguments");
  }
  // Hashed from the raw bytes so a binary argument digests exactly as on Redis.
  const digest = sha1HexBytes(readBytes(api, state, 1));
  api.lua_settop(state, 0);
  pushString(api, state, digest);
  return 1;
}

// ---------------------------------------------------------------------------
// Script execution
// ---------------------------------------------------------------------------

/**
 * Compiles a script without running it, returning an error message or null.
 * SCRIPT LOAD rejects a script that does not compile rather than caching it.
 */
export function checkScriptSyntax(body: string): string | null {
  if (!sandbox) return null;
  const { api, state } = sandbox;
  api.lua_settop(state, 0);
  const error = loadScript(api, state, body);
  api.lua_settop(state, 0);
  return error;
}

export interface RunScriptOptions {
  body: string;
  keys: string[];
  argv: string[];
  dispatch: ScriptDispatch;
}

/**
 * Runs a script body to completion and converts its return value to a Redis reply.
 *
 * Synchronous by construction: `lua_pcallk` does not return until the script
 * finishes, so no other request can observe or mutate the store mid-script.
 */
export function runScript(options: RunScriptOptions): RedisResult {
  if (!sandbox) {
    return { error: "ERR Lua scripting engine is not initialised" };
  }
  if (activeDispatch) {
    return { error: "ERR Lua scripts cannot be nested" };
  }

  const { api, state } = sandbox;
  api.lua_settop(state, 0);

  const compileError = loadScript(api, state, options.body);
  if (compileError) return { error: compileError };

  pushScriptEnv(sandbox, options.keys, options.argv);
  // Upvalue 1 of a main chunk is _ENV; setting it swaps the script's globals
  // wholesale, so nothing it assigns can outlive this call.
  api.lua_setupvalue(state, -2, 1);

  activeDispatch = options.dispatch;
  deadline = Date.now() + scriptTimeoutMs;
  let status: number;
  try {
    status = api.lua_pcallk(state, 0, 1, 0, 0, null);
  } catch (error) {
    // A JS exception (an allocation failure, say) thrown from a host callback
    // unwinds through the VM without Lua's own cleanup, so its C-call depth is
    // left unbalanced. A few hundred of those and the interpreter refuses every
    // call with "C stack overflow", permanently. The state cannot be trusted, so
    // it is discarded and rebuilt on the next use.
    discardSandbox();
    return { error: `ERR ${(error as Error).message}` };
  } finally {
    activeDispatch = null;
    deadline = null;
  }

  try {
    if (status !== LUA_OK) return { error: runtimeError(api, state) };
    const converted = luaToReply(api, state, -1, 0);
    return "error" in converted ? { error: converted.error } : { result: converted.value };
  } finally {
    api.lua_settop(state, 0);
  }
}

function loadScript(api: LuaWasm, state: number, body: string): string | null {
  const bytes = ENCODER.encode(body);
  const pointer = api.module._malloc(bytes.length + 1);
  if (pointer === 0) return "ERR out of memory loading script";
  let status: number;
  try {
    api.module.HEAPU8.set(bytes, pointer);
    api.module.HEAPU8[pointer + bytes.length] = 0;
    status = api.luaL_loadbufferx(state, pointer, bytes.length, "@user_script", null);
  } finally {
    api.module._free(pointer);
  }
  if (status === LUA_OK) return null;

  const message = readString(api, state, -1);
  api.lua_settop(state, 0);
  return `ERR Error compiling script (new function): ${message}`;
}

/** Reads the error value left by a failed `lua_pcallk` and renders it as a Redis error. */
function runtimeError(api: LuaWasm, state: number): string {
  const type = api.lua_type(state, -1);
  if (type === LuaType.Table) {
    // A table error is passed through verbatim; Redis does not add an ERR prefix
    // to one, on the assumption the script supplied its own error code.
    const err = rawFieldAsString(api, state, api.lua_absindex(state, -1), "err");
    return err ?? "ERR unknown error";
  }
  const message =
    type === LuaType.String || type === LuaType.Number
      ? readString(api, state, -1)
      : "unknown error";
  if (message.endsWith(TIMEOUT_SENTINEL)) {
    return "ERR Script exceeded maximum execution time";
  }
  return `ERR ${message.replace(/[\r\n]/g, " ")}`;
}

/**
 * Pushes a fresh environment table for one script: empty, so every assignment the
 * script makes hits `__newindex` and is refused, with reads falling through to the
 * real globals. KEYS, ARGV and `_G` are raw-set, which bypasses that guard.
 */
function pushScriptEnv({ api, state, envMetaRef }: Sandbox, keys: string[], argv: string[]): void {
  api.lua_createtable(state, 0, 3);
  api.lua_rawgeti(state, LUA_REGISTRYINDEX, BigInt(envMetaRef));
  api.lua_setmetatable(state, -2);

  pushStringTable(api, state, "KEYS", keys);
  pushStringTable(api, state, "ARGV", argv);

  // `_G` is resolved by the environment's __index, not stored here: a stored key
  // could be removed by the script, exposing the real globals table behind it.
}

/** Raw-sets `name` to a 1-indexed table of `values` on the table below the top. */
function pushStringTable(api: LuaWasm, state: number, name: string, values: string[]): void {
  pushString(api, state, name);
  api.lua_createtable(state, values.length, 0);
  values.forEach((value, offset) => {
    pushString(api, state, value);
    api.lua_rawseti(state, -2, BigInt(offset + 1));
  });
  api.lua_rawset(state, -3);
}
