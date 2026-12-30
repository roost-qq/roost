// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.function
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.json.JSONObject

/**
 * QuickJS-ng engine: registers the native bridge, evaluates the wrapped
 * @roost/kernel bundle and the shell bootstrap, then drives RoostShell.
 */
class QuickJsKernelEngine(
    private val sources: KernelSources,
    private val logger: (String) -> Unit = {},
) : KernelEngine {
    private var runtime: QuickJs? = null
    private var version: String = "unknown"

    override val engineName: String get() = "quickjs-ng"
    override val engineVersion: String get() = version
    override val isClosed: Boolean get() = runtime?.isClosed ?: true

    override fun start(store: StateStore, host: HostBridge): String {
        check(runtime == null) { "engine: already started" }
        val js = QuickJs.create(Dispatchers.Unconfined)
        try {
            js.evaluationTimeoutMillis = EVALUATION_TIMEOUT_MS
            js.memoryLimit = MEMORY_LIMIT_BYTES
            version = js.version
            registerBridge(js, store, host)
            val report = runBlocking {
                js.evaluate<Unit>(sources.kernelBundle, filename = "kernel.bundle.js")
                js.evaluate<Unit>(sources.shell, filename = "shell.js")
                js.evaluate<String>("await RoostShell.start()")
            }
            runtime = js
            return report
        } catch (error: Throwable) {
            closeQuietly(js, "after failed start")
            throw error
        }
    }

    override fun ping(message: String): String {
        val js = runtime ?: throw IllegalStateException("engine: not started")
        val literal = JSONObject.quote(message)
        return runBlocking { js.evaluate<String>("RoostShell.ping($literal)") }
    }

    override fun stop(): String {
        val js = runtime ?: return ALREADY_STOPPED
        return runBlocking { js.evaluate<String>("await RoostShell.stop()") }
    }

    override fun close() {
        val js = runtime ?: return
        runtime = null
        closeQuietly(js, "on close")
    }

    private fun closeQuietly(js: QuickJs, context: String) {
        try {
            if (!js.isClosed) js.close()
        } catch (error: Throwable) {
            logger("engine: close error $context: ${error.message}")
        }
    }

    private fun registerBridge(js: QuickJs, store: StateStore, host: HostBridge) {
        js.function("__roost_arch") { _ -> host.arch }
        js.function("__roost_data_dir") { _ -> host.dataDirPath }
        js.function("__roost_now") { _ -> host.now() }
        js.function("__roost_uuid") { _ -> host.uuid() }
        js.function("__roost_sha256") { args -> host.sha256(arg(args, 0)) }
        js.function("__roost_log") { args ->
            host.log("${arg(args, 0)}: ${arg(args, 1)}")
            null
        }
        js.function("__roost_fs_read") { args -> host.readText(arg(args, 0)) }
        js.function("__roost_fs_write") { args ->
            host.writeText(arg(args, 0), arg(args, 1))
            null
        }
        js.function("__roost_fs_exists") { args -> host.exists(arg(args, 0)) }
        js.function("__roost_fs_mkdirp") { args ->
            host.mkdirp(arg(args, 0))
            null
        }
        js.function("__roost_store_get") { args -> store.get(arg(args, 0)) }
        js.function("__roost_store_put") { args ->
            store.put(arg(args, 0), arg(args, 1))
            null
        }
        js.function("__roost_store_remove") { args ->
            store.remove(arg(args, 0))
            null
        }
        js.function("__roost_store_flush") { _ -> store.flush() }
        js.function("__roost_store_status") { _ -> store.statusJson() }
    }

    private fun arg(args: Array<Any?>, index: Int): String {
        val value = args.getOrNull(index)
        return value?.toString() ?: throw IllegalArgumentException("bridge: missing argument $index")
    }

    companion object {
        const val EVALUATION_TIMEOUT_MS = 10_000L
        const val MEMORY_LIMIT_BYTES = 16L * 1024 * 1024
        private const val ALREADY_STOPPED = "{\"ok\":true,\"alreadyStopped\":true}"
    }
}
