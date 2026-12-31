// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class HostLifecycleTest {
    @get:Rule
    val temp = TemporaryFolder()

    private fun countLogs(logs: List<String>, prefix: String): Int = logs.count { it.startsWith(prefix) }

    @Test
    fun startAndStopAreIdempotentAndRestartable() {
        val dir = temp.newFolder("data")
        val logs = mutableListOf<String>()
        val lifecycle = HostLifecycle(
            dataDir = dir,
            engineFactory = { QuickJsKernelEngine(TestSupport.realSources()) },
            logger = { logs += it },
        )
        val first = lifecycle.start()
        val second = lifecycle.start()
        assertEquals(first, second)
        assertEquals(HostLifecycle.State.RUNNING, lifecycle.state)
        assertEquals(1, JSONObject(first).getInt("bootCount"))
        assertEquals(1, countLogs(logs, "HOST-ANDROID-START"))
        assertEquals(1, countLogs(logs, "HOST-ANDROID-READY"))

        val pong = JSONObject(lifecycle.ping("lifecycle"))
        assertEquals("lifecycle", pong.getString("received"))
        assertEquals(1, countLogs(logs, "HOST-ANDROID-PING"))

        val stopped = lifecycle.stop()
        assertNotNull(stopped)
        assertTrue(JSONObject(stopped!!).getBoolean("ok"))
        assertEquals(HostLifecycle.State.STOPPED, lifecycle.state)
        assertNull(lifecycle.stop())
        assertEquals(1, countLogs(logs, "HOST-ANDROID-STOP begin"))
        assertEquals(1, countLogs(logs, "HOST-ANDROID-STOP done"))

        val restarted = JSONObject(lifecycle.start())
        assertEquals(2, restarted.getInt("bootCount"))
        assertEquals(1, restarted.getInt("restoredFromPrevious"))
        assertNotNull(restarted.getJSONObject("previousStop"))
        assertEquals(2, countLogs(logs, "HOST-ANDROID-READY"))
        assertNotNull(lifecycle.stop())
    }

    @Test
    fun disposeIsIdempotentAndBlocksRestart() {
        val dir = temp.newFolder("data")
        val logs = mutableListOf<String>()
        val lifecycle = HostLifecycle(
            dataDir = dir,
            engineFactory = { QuickJsKernelEngine(TestSupport.realSources()) },
            logger = { logs += it },
        )
        assertNull(lifecycle.stop())
        lifecycle.start()
        assertNotNull(lifecycle.dispose())
        assertEquals(HostLifecycle.State.DISPOSED, lifecycle.state)
        assertNull(lifecycle.dispose())
        assertNull(lifecycle.stop())
        assertEquals(1, countLogs(logs, "HOST-ANDROID-DISPOSED"))
        assertThrows(IllegalStateException::class.java) { lifecycle.start() }
    }

    @Test
    fun disposeBeforeStartIsSafe() {
        val logs = mutableListOf<String>()
        val lifecycle = HostLifecycle(
            dataDir = temp.newFolder("data"),
            engineFactory = { QuickJsKernelEngine(TestSupport.realSources()) },
            logger = { logs += it },
        )
        assertNull(lifecycle.dispose())
        assertEquals(HostLifecycle.State.DISPOSED, lifecycle.state)
        assertEquals(1, countLogs(logs, "HOST-ANDROID-DISPOSED"))
    }

    @Test
    fun engineInitFailureCleansUpHalfInitializedResources() {
        val dir = temp.newFolder("data")
        val logs = mutableListOf<String>()
        var createdStore: StateStore? = null
        var failEngine = true
        val failing = object : KernelEngine {
            override val engineName: String = "spy"
            override val engineVersion: String = "1"
            private var closed = false
            override val isClosed: Boolean get() = closed
            override fun start(store: StateStore, host: HostBridge): String = throw IllegalStateException("engine init boom")
            override fun ping(message: String): String = ""
            override fun stop(): String = ""
            override fun close() { closed = true }
        }
        val lifecycle = HostLifecycle(
            dataDir = dir,
            engineFactory = {
                if (failEngine) failing else QuickJsKernelEngine(TestSupport.realSources())
            },
            logger = { logs += it },
            storeFactory = { file -> StateStore(file).also { createdStore = it } },
        )
        assertThrows(IllegalStateException::class.java) { lifecycle.start() }
        assertTrue(failing.isClosed)
        assertTrue(createdStore!!.isClosed)
        assertEquals(HostLifecycle.State.STOPPED, lifecycle.state)
        assertTrue(logs.any { it.startsWith("HOST-ANDROID-ERROR") })

        failEngine = false
        val report = JSONObject(lifecycle.start())
        assertEquals(1, report.getInt("bootCount"))
        assertNotNull(lifecycle.stop())
    }

    @Test
    fun jsExceptionCleansUpEngineAndStoreWithoutPartialState() {
        val dir = temp.newFolder("data")
        val logs = mutableListOf<String>()
        val badBundle = temp.newFile("bad-bundle.js").apply { writeText("throw new Error('boom from js');") }
        var useBad = true
        var createdStore: StateStore? = null
        val lifecycle = HostLifecycle(
            dataDir = dir,
            engineFactory = {
                val sources = if (useBad) {
                    FileKernelSources(badBundle, TestSupport.shellFile)
                } else {
                    TestSupport.realSources()
                }
                QuickJsKernelEngine(sources)
            },
            logger = { logs += it },
            storeFactory = { file -> StateStore(file).also { createdStore = it } },
        )
        assertThrows(Exception::class.java) { lifecycle.start() }
        assertTrue(createdStore!!.isClosed)
        assertEquals(HostLifecycle.State.STOPPED, lifecycle.state)
        assertTrue(logs.any { it.startsWith("HOST-ANDROID-ERROR") })
        assertEquals(0, countLogs(logs, "HOST-ANDROID-READY"))

        useBad = false
        val report = JSONObject(lifecycle.start())
        assertEquals(1, report.getInt("bootCount"))
        assertEquals(0, report.getInt("restoredFromPrevious"))
        assertNotNull(lifecycle.stop())
    }

    @Test
    fun futureVersionStoreStartsReadOnlyAndStopDoesNotFail() {
        val dir = temp.newFolder("data")
        val stateFile = File(dir, HostLifecycle.STATE_FILE)
        val original = "{\"version\":2,\"entries\":{\"boots\":\"9\"}}"
        stateFile.writeText(original)
        val logs = mutableListOf<String>()
        val lifecycle = HostLifecycle(
            dataDir = dir,
            engineFactory = { QuickJsKernelEngine(TestSupport.realSources()) },
            logger = { logs += it },
        )
        val report = JSONObject(lifecycle.start())
        assertTrue(report.getBoolean("ok"))
        assertEquals("FUTURE_VERSION", report.getJSONObject("storage").getString("status"))
        assertTrue(report.getJSONObject("storage").getBoolean("readOnly"))
        assertEquals(0, report.getInt("bootCount"))
        assertFalse(report.getJSONObject("lastFlush").getBoolean("ok"))
        assertEquals(original, stateFile.readText())
        assertTrue(logs.any { it.startsWith("HOST-ANDROID-STORE") && it.contains("readOnly=true") })

        val stopped = lifecycle.stop()
        assertNotNull(stopped)
        assertTrue(JSONObject(stopped!!).getBoolean("ok"))
        assertTrue(logs.any { it.startsWith("HOST-ANDROID-STORE read-only skip flush") })
        assertEquals(original, stateFile.readText())
    }

    @Test
    fun failedProbeBlocksStartupAndCleansUp() {
        val dir = temp.newFolder("data")
        File(dir, "probe").writeText("blocks probe directory")
        val logs = mutableListOf<String>()
        var createdStore: StateStore? = null
        val lifecycle = HostLifecycle(
            dataDir = dir,
            engineFactory = { QuickJsKernelEngine(TestSupport.realSources()) },
            logger = { logs += it },
            storeFactory = { file -> StateStore(file).also { createdStore = it } },
        )
        val error = assertThrows(IllegalStateException::class.java) { lifecycle.start() }
        assertTrue(error.message!!.contains("failed start"))
        assertTrue(createdStore!!.isClosed)
        assertEquals(HostLifecycle.State.STOPPED, lifecycle.state)
        assertTrue(logs.any { it.startsWith("HOST-ANDROID-ERROR") })
        assertTrue(logs.none { it.startsWith("HOST-ANDROID-READY") })
    }

    @Test
    fun stopFailureStillReleasesResourcesAndAllowsRestart() {
        val dir = temp.newFolder("data")
        val logs = mutableListOf<String>()
        var createdStore: StateStore? = null
        var createdEngine: KernelEngine? = null
        var failStop = true
        val lifecycle = HostLifecycle(
            dataDir = dir,
            engineFactory = {
                val delegate = QuickJsKernelEngine(TestSupport.realSources())
                val engine: KernelEngine = if (failStop) {
                    object : KernelEngine by delegate {
                        override fun stop(): String = throw IllegalStateException("stop boom")
                    }
                } else {
                    delegate
                }
                engine.also { createdEngine = it }
            },
            logger = { logs += it },
            storeFactory = { file -> StateStore(file).also { createdStore = it } },
        )
        lifecycle.start()
        assertThrows(IllegalStateException::class.java) { lifecycle.stop() }
        assertTrue(createdEngine!!.isClosed)
        assertTrue(createdStore!!.isClosed)
        assertEquals(HostLifecycle.State.STOPPED, lifecycle.state)
        assertTrue(logs.any { it.startsWith("HOST-ANDROID-ERROR stop failed") })
        assertTrue(logs.any { it.startsWith("HOST-ANDROID-STOP done") })

        failStop = false
        val report = JSONObject(lifecycle.start())
        assertEquals(2, report.getInt("bootCount"))
        assertEquals(1, report.getInt("restoredFromPrevious"))
        assertNotNull(lifecycle.stop())
    }
}
