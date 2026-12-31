// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import org.json.JSONObject

/**
 * Lifecycle controller: start() opens storage, creates the QuickJS engine and
 * mounts the kernel module; stop() disposes the kernel context, releases the
 * runtime and flushes/closes storage. Both are idempotent; failures clean up
 * any half-initialized resources before rethrowing.
 */
class HostLifecycle(
    private val dataDir: File,
    private val engineFactory: () -> KernelEngine,
    private val logger: (String) -> Unit = {},
    private val storeFactory: (File) -> StateStore = { StateStore(it) },
    private val arch: String = System.getProperty("os.arch") ?: "unknown",
) {
    enum class State { STOPPED, RUNNING, DISPOSED }

    var state: State = State.STOPPED
        private set

    private var store: StateStore? = null
    private var bridge: HostBridge? = null
    private var engine: KernelEngine? = null
    private var lastStartReport: String? = null

    @Synchronized
    fun start(): String {
        check(state != State.DISPOSED) { "host lifecycle: disposed" }
        if (state == State.RUNNING) return lastStartReport ?: "{}"
        logger("HOST-ANDROID-START dataDir=${dataDir.absolutePath}")
        var createdStore: StateStore? = null
        var createdEngine: KernelEngine? = null
        try {
            val newStore = storeFactory(File(dataDir, STATE_FILE))
            createdStore = newStore
            val load = newStore.open()
            logger(
                "HOST-ANDROID-STORE status=${load.status} entries=${load.entries} degraded=${load.degraded} " +
                    "readOnly=${load.readOnly} reason=${load.reason ?: "-"}",
            )
            val newBridge = HostBridge(dataDir, arch = arch, logger = { message -> logger("HOST-ANDROID-JS $message") })
            val newEngine = engineFactory()
            createdEngine = newEngine
            val report = newEngine.start(newStore, newBridge)
            ensureStartReportOk(report)
            store = newStore
            bridge = newBridge
            engine = newEngine
            lastStartReport = report
            state = State.RUNNING
            logger("HOST-ANDROID-READY engine=${newEngine.engineName}@${newEngine.engineVersion} $report")
            return report
        } catch (error: Throwable) {
            logger("HOST-ANDROID-ERROR start failed: ${error.javaClass.simpleName}: ${error.message}")
            cleanupAfterFailedStart(createdEngine, createdStore)
            throw error
        }
    }

    @Synchronized
    fun ping(message: String): String {
        val active = engine ?: throw IllegalStateException("host lifecycle: not running")
        val pong = active.ping(message)
        logger("HOST-ANDROID-PING $pong")
        return pong
    }

    @Synchronized
    fun stop(): String? {
        if (state != State.RUNNING) return null
        logger("HOST-ANDROID-STOP begin")
        val activeEngine = engine
        val activeStore = store
        val outcome = StopOutcome()
        stopEngine(outcome, activeEngine)
        releaseEngine(outcome, activeEngine)
        releaseStore(outcome, activeStore)
        engine = null
        bridge = null
        store = null
        lastStartReport = null
        state = State.STOPPED
        logger("HOST-ANDROID-STOP done engineClosed=${activeEngine?.isClosed ?: true} storage=${outcome.storageInfo} report=${outcome.report}")
        if (outcome.failure != null) throw outcome.failure!!
        return outcome.report
    }

    private class StopOutcome {
        var report: String? = null
        var failure: Throwable? = null
        var storageInfo: String = "none"
    }

    private fun recordFailure(outcome: StopOutcome, error: Throwable, context: String) {
        if (outcome.failure == null) outcome.failure = error
        logger("HOST-ANDROID-ERROR $context: ${error.message}")
    }

    private fun stopEngine(outcome: StopOutcome, activeEngine: KernelEngine?) {
        if (activeEngine == null || activeEngine.isClosed) return
        try {
            outcome.report = activeEngine.stop()
        } catch (error: Throwable) {
            recordFailure(outcome, error, "stop failed")
        }
    }

    private fun releaseEngine(outcome: StopOutcome, activeEngine: KernelEngine?) {
        if (activeEngine == null) return
        try {
            activeEngine.close()
        } catch (error: Throwable) {
            recordFailure(outcome, error, "engine close")
        }
    }

    private fun releaseStore(outcome: StopOutcome, activeStore: StateStore?) {
        if (activeStore == null) return
        if (activeStore.isReadOnly) {
            outcome.storageInfo = "read-only(${activeStore.loadStatus.name})"
            logger("HOST-ANDROID-STORE read-only skip flush status=${activeStore.loadStatus.name} reason=${activeStore.readOnlyReason ?: "-"}")
        } else {
            try {
                outcome.storageInfo = activeStore.flush()
            } catch (error: Throwable) {
                recordFailure(outcome, error, "store flush")
            }
        }
        try {
            activeStore.close()
        } catch (error: Throwable) {
            recordFailure(outcome, error, "store close")
        }
    }

    private fun ensureStartReportOk(report: String) {
        val parsed = try {
            JSONObject(report)
        } catch (error: Exception) {
            throw IllegalStateException("host lifecycle: start report is not valid JSON")
        }
        if (!parsed.optBoolean("ok", false)) {
            val probeReason = parsed.optJSONObject("probe")?.optString("reason").orEmpty()
            val suffix = if (probeReason.isEmpty()) "" else ": $probeReason"
            throw IllegalStateException("host lifecycle: engine reported failed start$suffix")
        }
    }

    @Synchronized
    fun dispose(): String? {
        if (state == State.DISPOSED) return null
        try {
            return stop()
        } finally {
            state = State.DISPOSED
            lastStartReport = null
            logger("HOST-ANDROID-DISPOSED")
        }
    }

    private fun cleanupAfterFailedStart(failedEngine: KernelEngine?, failedStore: StateStore?) {
        if (failedEngine != null) {
            try {
                failedEngine.close()
            } catch (error: Throwable) {
                logger("HOST-ANDROID-ERROR engine cleanup: ${error.message}")
            }
        }
        if (failedStore != null) {
            try {
                failedStore.close()
            } catch (error: Throwable) {
                logger("HOST-ANDROID-ERROR store cleanup: ${error.message}")
            }
        }
        engine = null
        bridge = null
        store = null
        lastStartReport = null
        state = State.STOPPED
    }

    companion object {
        const val STATE_FILE = "state.json"
    }
}
