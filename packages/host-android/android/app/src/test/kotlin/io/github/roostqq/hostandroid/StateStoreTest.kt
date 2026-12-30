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

class StateStoreTest {
    @get:Rule
    val temp = TemporaryFolder()

    private fun stateFile(dir: File) = File(dir, HostLifecycle.STATE_FILE)

    @Test
    fun missingFileStartsEmptyAndFlushPersistsAcrossInstances() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.MISSING, load.status)
        assertEquals(0, load.entries)
        assertFalse(load.degraded)
        assertNull(store.get("boots"))
        store.put("boots", "1")
        store.put("lastBoot", "{\"at\":1}")
        store.put("temp", "\"remove-me\"")
        store.remove("temp")
        val flushed = JSONObject(store.flush())
        assertTrue(flushed.getBoolean("ok"))
        assertEquals(2, flushed.getInt("entries"))
        store.close()

        val reopened = StateStore(stateFile(dir))
        val second = reopened.open()
        assertEquals(StateStore.LoadStatus.LOADED, second.status)
        assertEquals(2, second.entries)
        assertFalse(second.degraded)
        assertEquals("1", reopened.get("boots"))
        assertEquals("{\"at\":1}", reopened.get("lastBoot"))
        assertNull(reopened.get("temp"))
        reopened.put("boots", "2")
        reopened.flush()
        reopened.close()

        val third = StateStore(stateFile(dir))
        third.open()
        assertEquals("2", third.get("boots"))
        third.close()
    }

    @Test
    fun corruptPrimaryRecoversFromBackupAndQuarantines() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        store.put("boots", "7")
        store.flush()
        store.close()

        stateFile(dir).writeText("{not valid json")
        val recovered = StateStore(stateFile(dir))
        val load = recovered.open()
        assertEquals(StateStore.LoadStatus.RECOVERED_FROM_BACKUP, load.status)
        assertTrue(load.degraded)
        assertEquals("7", recovered.get("boots"))
        assertTrue(File(dir, "${HostLifecycle.STATE_FILE}.corrupt").exists())
        recovered.put("boots", "8")
        recovered.flush()
        recovered.close()

        val after = StateStore(stateFile(dir))
        val next = after.open()
        assertEquals(StateStore.LoadStatus.LOADED, next.status)
        assertFalse(next.degraded)
        assertEquals("8", after.get("boots"))
        after.close()
    }

    @Test
    fun corruptPrimaryAndBackupDegradeToEmptyStore() {
        val dir = temp.newFolder("data")
        stateFile(dir).writeText("garbage")
        File(dir, "${HostLifecycle.STATE_FILE}.bak").writeText("{\"version\":99,\"entries\":{}}")
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.CORRUPT, load.status)
        assertTrue(load.degraded)
        assertEquals(0, load.entries)
        store.put("fresh", "\"value\"")
        val flushed = JSONObject(store.flush())
        assertTrue(flushed.getBoolean("degraded"))
        store.close()

        val next = StateStore(stateFile(dir))
        assertEquals(StateStore.LoadStatus.LOADED, next.open().status)
        assertEquals("\"value\"", next.get("fresh"))
        next.close()
    }

    @Test
    fun missingPrimaryRecoversFromValidBackup() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        store.put("boots", "3")
        store.flush()
        store.close()

        assertTrue(stateFile(dir).delete())
        val recovered = StateStore(stateFile(dir))
        val load = recovered.open()
        assertEquals(StateStore.LoadStatus.RECOVERED_FROM_BACKUP, load.status)
        assertFalse(load.degraded)
        assertEquals("3", recovered.get("boots"))
        recovered.close()
    }

    @Test
    fun unsupportedVersionIsTreatedAsCorrupt() {
        val dir = temp.newFolder("data")
        stateFile(dir).writeText("{\"version\":2,\"entries\":{\"a\":\"1\"}}")
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.CORRUPT, load.status)
        assertTrue(load.degraded)
        store.close()
    }

    @Test
    fun closedStoreRejectsOperationsAndReportsClosedStatus() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        assertThrows(IllegalStateException::class.java) { store.flush() }
        store.open()
        store.close()
        assertTrue(store.isClosed)
        assertThrows(IllegalStateException::class.java) { store.put("a", "1") }
        assertThrows(IllegalStateException::class.java) { store.flush() }
        val status = JSONObject(store.statusJson())
        assertTrue(status.getBoolean("closed"))
        assertEquals(1, status.getInt("version"))
        assertNotNull(status.getString("path"))
    }
}
