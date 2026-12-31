// SPDX-License-Identifier: MPL-2.0
/**
 * Roost host-android shell bootstrap (evaluated inside QuickJS-ng).
 *
 * It turns the native bridge registered by QuickJsKernelEngine.kt into the
 * Host API and a versioned storage service, then mounts a minimal Roost module
 * on the unmodified @roost/kernel bundle (globalThis.RoostKernel).
 */
(function (global) {
  "use strict";

  var shellState = null;

  function bridge(name) {
    var fn = global[name];
    if (typeof fn !== "function") throw new Error("shell: missing bridge function " + name);
    return fn;
  }

  function createHost() {
    var arch = bridge("__roost_arch");
    var dataDir = bridge("__roost_data_dir");
    var now = bridge("__roost_now");
    var uuid = bridge("__roost_uuid");
    var sha256 = bridge("__roost_sha256");
    var log = bridge("__roost_log");
    var readText = bridge("__roost_fs_read");
    var writeText = bridge("__roost_fs_write");
    var exists = bridge("__roost_fs_exists");
    var mkdirp = bridge("__roost_fs_mkdirp");
    return {
      platform: { os: "android", arch: String(arch()), runtime: "quickjs" },
      dataDir: String(dataDir()),
      now: function () {
        return now();
      },
      uuid: function () {
        return String(uuid());
      },
      sha256: function (text) {
        return String(sha256(String(text)));
      },
      log: function (level, message) {
        log(String(level), String(message));
      },
      fs: {
        readText: async function (file) {
          return String(readText(String(file)));
        },
        writeText: async function (file, text) {
          writeText(String(file), String(text));
        },
        exists: async function (file) {
          return Boolean(exists(String(file)));
        },
        mkdirp: async function (dir) {
          mkdirp(String(dir));
        }
      }
    };
  }

  function createStorage() {
    var storeGet = bridge("__roost_store_get");
    var storePut = bridge("__roost_store_put");
    var storeRemove = bridge("__roost_store_remove");
    var storeFlush = bridge("__roost_store_flush");
    var storeStatus = bridge("__roost_store_status");

    function inspect(key) {
      var raw = storeGet(String(key));
      if (raw === null || raw === undefined) return { present: false, parsed: true, value: undefined };
      try {
        return { present: true, parsed: true, value: JSON.parse(String(raw)) };
      } catch (error) {
        return { present: true, parsed: false, value: undefined, error: errorText(error) };
      }
    }

    return {
      version: 1,
      inspect: inspect,
      get: function (key) {
        var item = inspect(key);
        return item.present && item.parsed ? item.value : undefined;
      },
      put: function (key, value) {
        storePut(String(key), JSON.stringify(value));
      },
      remove: function (key) {
        storeRemove(String(key));
      },
      flush: function () {
        return JSON.parse(String(storeFlush()));
      },
      status: function () {
        try {
          return JSON.parse(String(storeStatus()));
        } catch (error) {
          return { status: "UNKNOWN", readOnly: true, error: errorText(error) };
        }
      }
    };
  }

  function createRuntimeState() {
    return {
      activeEffects: 0,
      events: [],
      pongSeq: 0,
      lastPong: null,
      bootCount: 0,
      previousBoots: 0,
      previousStop: null,
      lastFlush: null,
      pongSeen: 0,
      stateStatus: "ok",
      stateIssues: [],
      storageError: null
    };
  }

  function errorText(error) {
    if (error && typeof error.message === "string") return error.message;
    return String(error);
  }

  function isFiniteNumber(value) {
    return typeof value === "number" && isFinite(value);
  }

  function isNonNegativeNumber(value) {
    return isFiniteNumber(value) && value >= 0;
  }

  function isNonNegativeInteger(value) {
    return isFiniteNumber(value) && value >= 0 && Math.floor(value) === value;
  }

  function isPlainObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function isValidBoots(value) {
    return isNonNegativeInteger(value);
  }

  function isValidLastBoot(value) {
    if (!isPlainObject(value)) return false;
    return (
      isNonNegativeNumber(value.at) &&
      typeof value.uuid === "string" &&
      value.uuid.length > 0 &&
      isNonNegativeInteger(value.bootCount)
    );
  }

  function isValidLastStop(value) {
    if (!isPlainObject(value)) return false;
    return isNonNegativeNumber(value.at) && isNonNegativeInteger(value.bootCount);
  }

  var STATE_VALIDATORS = {
    boots: isValidBoots,
    lastBoot: isValidLastBoot,
    lastStop: isValidLastStop
  };

  function resetStoredKey(storage, runtime, key) {
    try {
      storage.remove(key);
      runtime.events.push("state:reset:" + key);
    } catch (error) {
      runtime.events.push("state:reset-failed:" + key);
    }
  }

  function validateStoredState(storage, runtime) {
    var issues = [];
    var keys = ["boots", "lastBoot", "lastStop"];
    for (var i = 0; i < keys.length; i += 1) {
      var key = keys[i];
      var item = storage.inspect(key);
      if (!item.present) continue;
      if (!item.parsed || !STATE_VALIDATORS[key](item.value)) {
        issues.push(key);
        resetStoredKey(storage, runtime, key);
      }
    }
    return { status: issues.length === 0 ? "ok" : "corrupt", issues: issues };
  }

  function asBootCount(value) {
    return isNonNegativeInteger(value) ? value : 0;
  }

  function asPreviousStop(value) {
    return isValidLastStop(value) ? value : null;
  }

  function persistBoot(host, storage, runtime) {
    var previousBoots = asBootCount(storage.get("boots"));
    var previousStop = asPreviousStop(storage.get("lastStop"));
    var bootCount = previousBoots + 1;
    runtime.previousBoots = previousBoots;
    runtime.previousStop = previousStop;
    try {
      storage.put("boots", bootCount);
      storage.put("lastBoot", { at: host.now(), uuid: host.uuid(), bootCount: bootCount });
      runtime.bootCount = bootCount;
      runtime.lastFlush = storage.flush();
      runtime.events.push("boot:" + bootCount);
    } catch (error) {
      runtime.storageError = errorText(error);
      runtime.lastFlush = { ok: false, error: runtime.storageError };
      runtime.events.push("storage:write-failed");
      host.log("warn", "shell: storage write failed: " + runtime.storageError);
    }
  }

  function registerPing(ctx, host, runtime) {
    ctx.on("roost.ping", function (payload) {
      runtime.pongSeq += 1;
      var pong = { echo: payload, at: host.now(), uuid: host.uuid(), seq: runtime.pongSeq };
      runtime.lastPong = pong;
      runtime.events.push("ping:" + String(payload));
      ctx.emit("roost.pong", pong);
    });
  }

  function registerEffect(ctx, host, runtime) {
    ctx.effect(function () {
      runtime.activeEffects += 1;
      runtime.events.push("effect:inner:setup");
      return function () {
        runtime.activeEffects -= 1;
        runtime.events.push("effect:inner:cleanup");
        host.log("info", "shell: effect cleanup ran");
      };
    });
  }

  function createDisposer(host, storage, runtime) {
    return function () {
      runtime.activeEffects -= 1;
      runtime.events.push("apply:cleanup");
      try {
        storage.put("lastStop", { at: host.now(), bootCount: runtime.bootCount });
        storage.flush();
      } catch (error) {
        runtime.storageError = errorText(error);
        runtime.events.push("cleanup:error:" + runtime.storageError);
      }
      host.log("info", "shell: module disposer ran");
    };
  }

  function minimalModule() {
    return {
      name: "roost.minimal",
      inject: ["host", "storage"],
      apply: function (ctx) {
        var host = ctx.get("host");
        var storage = ctx.get("storage");
        if (!host || !storage) throw new Error("minimal: injected services missing");
        var runtime = shellState.runtime;
        runtime.activeEffects += 1;
        runtime.events.push("effect:setup");
        ctx.provide("minimal.echo", function (text) {
          return "echo:" + String(text);
        });
        registerPing(ctx, host, runtime);
        persistBoot(host, storage, runtime);
        registerEffect(ctx, host, runtime);
        return createDisposer(host, storage, runtime);
      }
    };
  }

  function cleanupEvents(runtime) {
    return runtime.events.filter(function (event) {
      return event.indexOf("cleanup") !== -1;
    });
  }

  function echoProbe(ctx) {
    var echo = ctx.get("minimal.echo");
    if (typeof echo !== "function") return null;
    return echo("probe");
  }

  async function runProbe(host, bootCount) {
    var marker = "roost-android:" + bootCount + ":" + host.uuid() + ":\u2713";
    var expected = marker + "\n";
    var result = {
      ok: false,
      path: "probe/last-boot.txt",
      exists: false,
      match: false,
      sha256: host.sha256(marker),
      reason: null
    };
    try {
      await host.fs.mkdirp("probe");
      await host.fs.writeText(result.path, expected);
      result.exists = Boolean(await host.fs.exists(result.path));
      if (!result.exists) {
        result.reason = "probe file missing after write";
        return result;
      }
      var text = await host.fs.readText(result.path);
      result.match = text === expected;
      if (!result.match) {
        result.reason = "probe content mismatch";
        return result;
      }
      result.ok = true;
      return result;
    } catch (error) {
      result.reason = "probe failed: " + errorText(error);
      return result;
    }
  }

  function buildStartReport(ctx, storage, fiber, probe) {
    var runtime = shellState.runtime;
    return JSON.stringify({
      ok: probe.ok === true,
      engine: "quickjs-ng",
      module: "roost.minimal",
      fiberState: fiber.state,
      fiberId: fiber.id,
      services: { host: ctx.has("host"), storage: ctx.has("storage"), echo: echoProbe(ctx) },
      bootCount: runtime.bootCount,
      restoredFromPrevious: runtime.previousBoots,
      previousStop: runtime.previousStop,
      stateStatus: runtime.stateStatus,
      stateIssues: runtime.stateIssues.slice(),
      lastFlush: runtime.lastFlush,
      storage: storage.status(),
      probe: probe,
      events: runtime.events.slice()
    });
  }

  function collectServicesAfter(ctx) {
    var names = ["host", "storage", "minimal.echo"];
    return names.filter(function (name) {
      return ctx.has(name);
    });
  }

  function rejectsAfterDispose(ctx) {
    var provideRejected = false;
    try {
      ctx.provide("late", 1);
    } catch (error) {
      provideRejected = true;
    }
    var pluginRejected = false;
    try {
      ctx.plugin({ name: "late", apply: function () {} });
    } catch (error) {
      pluginRejected = true;
    }
    return { provideRejected: provideRejected, pluginRejected: pluginRejected };
  }

  function buildStopReport(ctx, fiber, runtime) {
    var echoAfter = ctx.get("minimal.echo");
    var rejected = rejectsAfterDispose(ctx);
    return JSON.stringify({
      ok: true,
      fibersAfter: ctx.fibers.length,
      fiberState: fiber ? fiber.state : "MISSING",
      servicesAfter: collectServicesAfter(ctx),
      echoAfter: echoAfter === undefined ? null : String(echoAfter),
      provideRejected: rejected.provideRejected,
      pluginRejected: rejected.pluginRejected,
      activeEffects: runtime.activeEffects,
      cleanups: cleanupEvents(runtime),
      events: runtime.events.slice()
    });
  }

  function initializeShell() {
    var kernel = global.RoostKernel;
    if (!kernel || typeof kernel.createContext !== "function") {
      throw new Error("shell: RoostKernel bundle missing");
    }
    var ctx = kernel.createContext();
    var host = createHost();
    var storage = createStorage();
    var runtime = createRuntimeState();
    var validation = validateStoredState(storage, runtime);
    runtime.stateStatus = validation.status;
    runtime.stateIssues = validation.issues;
    shellState = { ctx: ctx, fiber: null, stopped: false, runtime: runtime };
    ctx.provide("host", host);
    ctx.provide("storage", storage);
    var fiber = ctx.plugin(minimalModule());
    shellState.fiber = fiber;
    if (fiber.state !== "ACTIVE") throw new Error("shell: module did not activate: " + fiber.state);
    ctx.on("roost.pong", function () {
      runtime.pongSeen += 1;
    });
    return { ctx: ctx, host: host, storage: storage, fiber: fiber };
  }

  global.RoostShell = {
    version: "0.1.0",

    start: async function () {
      if (shellState !== null) throw new Error("shell: already started");
      var parts = initializeShell();
      var probe = await runProbe(parts.host, shellState.runtime.bootCount);
      if (!probe.ok) shellState.runtime.events.push("probe:failed");
      return buildStartReport(parts.ctx, parts.storage, parts.fiber, probe);
    },

    ping: function (message) {
      if (!shellState || shellState.stopped) throw new Error("shell: not started");
      var runtime = shellState.runtime;
      var before = runtime.lastPong;
      shellState.ctx.emit("roost.ping", String(message));
      return JSON.stringify({
        ok: true,
        received: runtime.lastPong ? runtime.lastPong.echo : null,
        pong: runtime.lastPong,
        changed: runtime.lastPong !== before,
        pongsSeen: runtime.pongSeen,
        events: runtime.events.slice()
      });
    },

    stop: async function () {
      if (shellState === null || shellState.stopped) {
        return JSON.stringify({ ok: true, alreadyStopped: true });
      }
      var ctx = shellState.ctx;
      var fiber = shellState.fiber;
      var runtime = shellState.runtime;
      await ctx.dispose();
      shellState.stopped = true;
      var report = buildStopReport(ctx, fiber, runtime);
      shellState = null;
      return report;
    }
  };
})(globalThis);
