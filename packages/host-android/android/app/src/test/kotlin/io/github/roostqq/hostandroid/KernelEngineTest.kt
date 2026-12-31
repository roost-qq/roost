// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class KernelEngineTest {
    @get:Rule
    val temp = TemporaryFolder()

    private fun startEngine(dir: File): Triple<StateStore, QuickJsKernelEngine, JSONObject> {
        val store = StateStore(File(dir, HostLifecycle.STATE_FILE))
        store.open()
        val engine = QuickJsKernelEngine(TestSupport.realSources())
        val report = JSONObject(engine.start(store, HostBridge(dir)))
        return Triple(store, engine, report)
    }

    @Test
    fun startMountsMinimalModuleWithInjectedServices() {
        val dir = temp.newFolder("data")
        val (store, engine, report) = startEngine(dir)
        assertTrue(report.getBoolean("ok"))
        assertEquals("roost.minimal", report.getString("module"))
        assertEquals("quickjs-ng", report.getString("engine"))
        assertEquals("ACTIVE", report.getString("fiberState"))
        assertEquals("echo:probe", report.getJSONObject("services").getString("echo"))
        assertTrue(report.getJSONObject("services").getBoolean("host"))
        assertTrue(report.getJSONObject("services").getBoolean("storage"))
        assertEquals(1, report.getInt("bootCount"))
        assertEquals(0, report.getInt("restoredFromPrevious"))
        assertTrue(report.isNull("previousStop"))
        val probe = report.getJSONObject("probe")
        assertTrue(probe.getBoolean("exists"))
        assertTrue(probe.getBoolean("match"))
        assertEquals(64, probe.getString("sha256").length)
        val events = report.getJSONArray("events").toString()
        assertTrue(events.contains("boot:1"))
        assertTrue(events.contains("effect:setup"))
        assertNotEquals("unknown", engine.engineVersion)
        assertTrue(engine.engineVersion.isNotEmpty())
        engine.stop()
        engine.close()
        store.close()
    }

    @Test
    fun eventRoundtripAndDisposeAreReversible() {
        val dir = temp.newFolder("data")
        val (store, engine, _) = startEngine(dir)

        val first = JSONObject(engine.ping("hello-世界"))
        assertTrue(first.getBoolean("ok"))
        assertEquals("hello-世界", first.getString("received"))
        assertTrue(first.getBoolean("changed"))
        assertEquals(1, first.getInt("pongsSeen"))
        assertEquals(1, first.getJSONObject("pong").getInt("seq"))
        assertTrue(first.getJSONObject("pong").getString("uuid").isNotEmpty())
        assertTrue(first.getJSONObject("pong").getLong("at") > 0)

        val second = JSONObject(engine.ping("second"))
        assertEquals("second", second.getString("received"))
        assertEquals(2, second.getInt("pongsSeen"))
        assertEquals(2, second.getJSONObject("pong").getInt("seq"))

        val stopped = JSONObject(engine.stop())
        assertTrue(stopped.getBoolean("ok"))
        assertEquals(0, stopped.getInt("fibersAfter"))
        assertEquals("DISPOSED", stopped.getString("fiberState"))
        assertEquals(0, stopped.getJSONArray("servicesAfter").length())
        assertTrue(stopped.isNull("echoAfter"))
        assertTrue(stopped.getBoolean("provideRejected"))
        assertTrue(stopped.getBoolean("pluginRejected"))
        assertEquals(0, stopped.getInt("activeEffects"))
        val cleanups = stopped.getJSONArray("cleanups").toString()
        assertTrue(cleanups.contains("apply:cleanup"))
        assertTrue(cleanups.contains("effect:inner:cleanup"))
        val events = stopped.getJSONArray("events")
        assertTrue(indexOf(events, "apply:cleanup") < indexOf(events, "effect:inner:cleanup"))
        engine.close()
        store.close()

        val reopened = StateStore(File(dir, HostLifecycle.STATE_FILE))
        assertEquals(StateStore.LoadStatus.LOADED, reopened.open().status)
        assertEquals("1", reopened.get("boots"))
        val lastStop = JSONObject(reopened.get("lastStop")!!)
        assertEquals(1, lastStop.getInt("bootCount"))
        reopened.close()
    }

    @Test
    fun coldStartRestoresPersistedStateInFreshRuntime() {
        val dir = temp.newFolder("data")
        val (store1, engine1, report1) = startEngine(dir)
        assertEquals(1, report1.getInt("bootCount"))
        engine1.ping("before-restart")
        engine1.stop()
        engine1.close()
        store1.close()

        val (store2, engine2, report2) = startEngine(dir)
        assertEquals(2, report2.getInt("bootCount"))
        assertEquals(1, report2.getInt("restoredFromPrevious"))
        val previousStop = report2.getJSONObject("previousStop")
        assertEquals(1, previousStop.getInt("bootCount"))
        assertEquals("LOADED", report2.getJSONObject("storage").getString("status"))
        assertTrue(report2.getJSONObject("storage").getInt("entries") >= 3)
        assertTrue(report2.getJSONObject("probe").getBoolean("match"))
        val pong = JSONObject(engine2.ping("after-restart"))
        assertEquals("after-restart", pong.getString("received"))
        assertEquals(1, pong.getJSONObject("pong").getInt("seq"))
        engine2.stop()
        engine2.close()
        store2.close()
    }

    @Test
    fun corruptStateDegradesStartupThenRecoversOnNextBoot() {
        val dir = temp.newFolder("data")
        File(dir, HostLifecycle.STATE_FILE).writeText("not-json")
        File(dir, "${HostLifecycle.STATE_FILE}.bak").writeText("also-not-json")

        val (store1, engine1, report1) = startEngine(dir)
        assertTrue(report1.getBoolean("ok"))
        assertEquals("CORRUPT", report1.getJSONObject("storage").getString("status"))
        assertTrue(report1.getJSONObject("storage").getBoolean("degraded"))
        assertEquals(1, report1.getInt("bootCount"))
        assertEquals(0, report1.getInt("restoredFromPrevious"))
        assertTrue(report1.isNull("previousStop"))
        engine1.stop()
        engine1.close()
        store1.close()

        val (store2, engine2, report2) = startEngine(dir)
        assertEquals("LOADED", report2.getJSONObject("storage").getString("status"))
        assertFalse(report2.getJSONObject("storage").getBoolean("degraded"))
        assertEquals(2, report2.getInt("bootCount"))
        assertEquals(1, report2.getInt("restoredFromPrevious"))
        assertNotNull(report2.getJSONObject("previousStop"))
        engine2.stop()
        engine2.close()
        store2.close()
    }

    @Test
    fun nestedCorruptStateDegradesStartupWithoutBlocking() {
        val dir = temp.newFolder("data")
        File(dir, HostLifecycle.STATE_FILE).writeText(
            "{\"version\":1,\"entries\":{\"boots\":\"not-json\",\"lastBoot\":\"{broken\"}}",
        )
        val (store1, engine1, report1) = startEngine(dir)
        assertTrue(report1.getBoolean("ok"))
        assertEquals("CORRUPT", report1.getJSONObject("storage").getString("status"))
        assertTrue(report1.getJSONObject("storage").getBoolean("degraded"))
        assertEquals(1, report1.getInt("bootCount"))
        assertEquals(0, report1.getInt("restoredFromPrevious"))
        assertTrue(report1.isNull("previousStop"))
        assertTrue(report1.getJSONObject("probe").getBoolean("ok"))
        engine1.stop()
        engine1.close()
        store1.close()

        val (store2, engine2, report2) = startEngine(dir)
        assertEquals("LOADED", report2.getJSONObject("storage").getString("status"))
        assertEquals(2, report2.getInt("bootCount"))
        engine2.stop()
        engine2.close()
        store2.close()
    }

    private fun indexOf(array: JSONArray, value: String): Int {
        for (index in 0 until array.length()) {
            if (array.getString(index) == value) return index
        }
        return -1
    }
}
