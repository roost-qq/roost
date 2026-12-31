// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import java.io.IOException
import java.util.Collections
import java.util.concurrent.Executors
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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

    private fun corruptBackups(dir: File): List<File> =
        dir.listFiles()?.filter { it.name.startsWith("${HostLifecycle.STATE_FILE}.corrupt-") }?.sortedBy { it.name } ?: emptyList()

    private fun tempFiles(dir: File): List<File> =
        dir.listFiles()?.filter { it.name.endsWith(".tmp") } ?: emptyList()

    private class FaultyOps(
        private val delegate: StoreFileOps = DefaultStoreFileOps(),
        var failRead: Boolean = false,
        var failCopy: Boolean = false,
        var failWrite: Boolean = false,
    ) : StoreFileOps {
        override fun read(target: File): FileRead =
            if (failRead) FileRead.Failed("injected read failure") else delegate.read(target)

        override fun copy(source: File, target: File) {
            if (failCopy) throw IOException("injected copy failure")
            delegate.copy(source, target)
        }

        override fun writeAtomic(target: File, text: String) {
            if (failWrite) throw IOException("injected write failure")
            delegate.writeAtomic(target, text)
        }
    }

    @Test
    fun missingFileStartsEmptyAndFlushPersistsAcrossInstances() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.MISSING, load.status)
        assertEquals(0, load.entries)
        assertFalse(load.degraded)
        assertFalse(load.readOnly)
        assertNull(store.get("boots"))
        store.put("boots", "1")
        store.put("lastBoot", "{\"at\":1,\"uuid\":\"u1\",\"bootCount\":1}")
        store.put("temp", "\"remove-me\"")
        store.remove("temp")
        val flushed = JSONObject(store.flush())
        assertTrue(flushed.getBoolean("ok"))
        assertFalse(flushed.getBoolean("readOnly"))
        assertEquals(2, flushed.getInt("entries"))
        store.close()

        val reopened = StateStore(stateFile(dir))
        val second = reopened.open()
        assertEquals(StateStore.LoadStatus.LOADED, second.status)
        assertEquals(2, second.entries)
        assertFalse(second.degraded)
        assertFalse(second.readOnly)
        assertEquals("1", reopened.get("boots"))
        assertEquals("{\"at\":1,\"uuid\":\"u1\",\"bootCount\":1}", reopened.get("lastBoot"))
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
        assertFalse(load.readOnly)
        assertEquals("7", recovered.get("boots"))
        val backup = File(load.backupPath!!)
        assertTrue(backup.exists())
        assertEquals("{not valid json", backup.readText())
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
        File(dir, "${HostLifecycle.STATE_FILE}.bak").writeText("not-json-backup")
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.CORRUPT, load.status)
        assertTrue(load.degraded)
        assertFalse(load.readOnly)
        assertEquals(0, load.entries)
        assertNotNull(load.backupPath)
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
        assertFalse(load.readOnly)
        assertEquals("3", recovered.get("boots"))
        recovered.close()
    }

    @Test
    fun futureVersionIsReadOnlyAndPreservesFile() {
        val dir = temp.newFolder("data")
        val original = "{\"version\":2,\"entries\":{\"boots\":\"5\"}}"
        stateFile(dir).writeText(original)
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.FUTURE_VERSION, load.status)
        assertTrue(load.readOnly)
        assertTrue(load.degraded)
        assertEquals(0, load.entries)
        assertNull(load.backupPath)
        assertTrue(load.reason!!.contains("future version"))
        assertEquals(original, stateFile(dir).readText())
        assertTrue(corruptBackups(dir).isEmpty())

        assertThrows(IllegalStateException::class.java) { store.put("boots", "1") }
        assertThrows(IllegalStateException::class.java) { store.remove("boots") }
        assertThrows(IllegalStateException::class.java) { store.flush() }
        assertEquals(original, stateFile(dir).readText())

        val status = JSONObject(store.statusJson())
        assertEquals("FUTURE_VERSION", status.getString("status"))
        assertTrue(status.getBoolean("readOnly"))
        assertTrue(status.getString("reason").contains("future version"))
        store.close()
    }

    @Test
    fun lowerOrMissingVersionIsTreatedAsCorrupt() {
        val cases = listOf(
            "lower" to "{\"version\":0,\"entries\":{\"boots\":\"1\"}}",
            "missing" to "{\"entries\":{\"boots\":\"1\"}}",
        )
        for ((name, content) in cases) {
            val dir = temp.newFolder(name)
            stateFile(dir).writeText(content)
            val store = StateStore(stateFile(dir))
            val load = store.open()
            assertEquals(name, StateStore.LoadStatus.CORRUPT, load.status)
            assertTrue(name, load.degraded)
            assertFalse(name, load.readOnly)
            assertNotNull(name, load.backupPath)
            assertEquals(name, content, File(load.backupPath!!).readText())
            store.close()
        }
    }

    @Test
    fun nestedInvalidJsonEntryIsCorrupt() {
        val cases = listOf(
            "boots" to "{\"version\":1,\"entries\":{\"boots\":\"not-json\"}}",
            "lastBoot" to "{\"version\":1,\"entries\":{\"lastBoot\":\"{broken\"}}",
            "lastStop" to "{\"version\":1,\"entries\":{\"lastStop\":\"{\\\"at\\\":1\"}}",
        )
        for ((key, content) in cases) {
            val dir = temp.newFolder("nested-$key")
            stateFile(dir).writeText(content)
            val store = StateStore(stateFile(dir))
            val load = store.open()
            assertEquals(key, StateStore.LoadStatus.CORRUPT, load.status)
            assertTrue(key, load.degraded)
            assertFalse(key, load.readOnly)
            assertEquals(key, 0, load.entries)
            assertTrue(key, load.reason!!.contains(key))
            assertNotNull(key, load.backupPath)
            assertEquals(key, content, File(load.backupPath!!).readText())
            store.put("fresh", "\"ok\"")
            store.flush()
            store.close()

            val next = StateStore(stateFile(dir))
            assertEquals(key, StateStore.LoadStatus.LOADED, next.open().status)
            assertEquals(key, "\"ok\"", next.get("fresh"))
            next.close()
        }
    }

    @Test
    fun nestedWrongTypedFieldsAreCorrupt() {
        val cases = listOf(
            "boots-string" to "{\"boots\":\"\\\"two\\\"\"}",
            "boots-negative" to "{\"boots\":\"-1\"}",
            "lastBoot-missing-uuid" to "{\"lastBoot\":\"{\\\"at\\\":1,\\\"bootCount\\\":1}\"}",
            "lastBoot-empty-uuid" to "{\"lastBoot\":\"{\\\"at\\\":1,\\\"uuid\\\":\\\"\\\",\\\"bootCount\\\":1}\"}",
            "lastStop-bad-count" to "{\"lastStop\":\"{\\\"at\\\":1,\\\"bootCount\\\":\\\"x\\\"}\"}",
            "unknown-bad-json" to "{\"custom\":\"not-json\"}",
        )
        for ((name, entries) in cases) {
            val dir = temp.newFolder(name)
            stateFile(dir).writeText("{\"version\":1,\"entries\":$entries}")
            val store = StateStore(stateFile(dir))
            val load = store.open()
            assertEquals(name, StateStore.LoadStatus.CORRUPT, load.status)
            assertTrue(name, load.readOnly.not())
            assertNotNull(name, load.backupPath)
            store.close()
        }
    }

    @Test
    fun validUnknownJsonEntryLoads() {
        val dir = temp.newFolder("data")
        stateFile(dir).writeText("{\"version\":1,\"entries\":{\"custom\":\"{\\\"a\\\":[1,2]}\",\"boots\":\"4\"}}")
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.LOADED, load.status)
        assertEquals(2, load.entries)
        assertEquals("{\"a\":[1,2]}", store.get("custom"))
        store.close()
    }

    @Test
    fun corruptBackupsAreUniqueAndPreserveEachOriginal() {
        val dir = temp.newFolder("data")
        stateFile(dir).writeText("bad-first")
        val first = StateStore(stateFile(dir))
        val firstLoad = first.open()
        assertEquals(StateStore.LoadStatus.CORRUPT, firstLoad.status)
        first.close()

        stateFile(dir).writeText("bad-second")
        val second = StateStore(stateFile(dir))
        val secondLoad = second.open()
        assertEquals(StateStore.LoadStatus.CORRUPT, secondLoad.status)
        second.close()

        assertNotEquals(firstLoad.backupPath, secondLoad.backupPath)
        val backups = corruptBackups(dir)
        assertEquals(2, backups.size)
        val contents = backups.map { it.readText() }.toSet()
        assertEquals(setOf("bad-first", "bad-second"), contents)
    }

    @Test
    fun backupFailureKeepsOriginalAndMakesStoreReadOnly() {
        val dir = temp.newFolder("data")
        stateFile(dir).writeText("garbage")
        val ops = FaultyOps(failCopy = true)
        val store = StateStore(stateFile(dir), ops)
        val load = store.open()
        assertEquals(StateStore.LoadStatus.CORRUPT, load.status)
        assertTrue(load.degraded)
        assertTrue(load.readOnly)
        assertNull(load.backupPath)
        assertTrue(load.reason!!.contains("backup failed"))
        assertEquals("garbage", stateFile(dir).readText())
        assertTrue(corruptBackups(dir).isEmpty())

        assertThrows(IllegalStateException::class.java) { store.put("fresh", "\"v\"") }
        assertThrows(IllegalStateException::class.java) { store.flush() }
        assertEquals("garbage", stateFile(dir).readText())
        val status = JSONObject(store.statusJson())
        assertTrue(status.getBoolean("readOnly"))
        assertEquals("CORRUPT", status.getString("status"))
        store.close()
    }

    @Test
    fun ioErrorOnReadIsReadOnlyAndDoesNotQuarantine() {
        val dir = temp.newFolder("data")
        val original = "{\"version\":1,\"entries\":{\"boots\":\"6\"}}"
        stateFile(dir).writeText(original)
        val ops = FaultyOps(failRead = true)
        val store = StateStore(stateFile(dir), ops)
        val load = store.open()
        assertEquals(StateStore.LoadStatus.IO_ERROR, load.status)
        assertTrue(load.degraded)
        assertTrue(load.readOnly)
        assertEquals(0, load.entries)
        assertNull(load.backupPath)
        assertTrue(load.reason!!.contains("injected read failure"))
        assertEquals(original, stateFile(dir).readText())
        assertTrue(corruptBackups(dir).isEmpty())

        assertThrows(IllegalStateException::class.java) { store.put("boots", "1") }
        assertThrows(IllegalStateException::class.java) { store.remove("boots") }
        assertThrows(IllegalStateException::class.java) { store.flush() }
        assertEquals(original, stateFile(dir).readText())
        assertEquals("IO_ERROR", JSONObject(store.statusJson()).getString("status"))
        store.close()

        val healthy = StateStore(stateFile(dir))
        val reloaded = healthy.open()
        assertEquals(StateStore.LoadStatus.LOADED, reloaded.status)
        assertEquals("6", healthy.get("boots"))
        healthy.close()
    }

    @Test
    fun futureVersionBackupBlocksRecoveryAndStaysReadOnly() {
        val dir = temp.newFolder("data")
        val futureBackup = "{\"version\":2,\"entries\":{\"boots\":\"9\"}}"
        stateFile(dir).writeText("garbage")
        File(dir, "${HostLifecycle.STATE_FILE}.bak").writeText(futureBackup)
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.FUTURE_VERSION, load.status)
        assertTrue(load.readOnly)
        assertTrue(load.degraded)
        assertEquals(0, load.entries)
        assertNotNull(load.backupPath)
        assertEquals(futureBackup, File(dir, "${HostLifecycle.STATE_FILE}.bak").readText())
        assertThrows(IllegalStateException::class.java) { store.flush() }
        assertEquals(futureBackup, File(dir, "${HostLifecycle.STATE_FILE}.bak").readText())
        store.close()
    }

    @Test
    fun atomicWriteFailureCleansTempAndKeepsTarget() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        store.put("boots", "1")
        val targetDir = stateFile(dir)
        assertTrue(targetDir.mkdirs())
        val child = File(targetDir, "keep.txt")
        child.writeText("keep")
        assertThrows(IOException::class.java) { store.flush() }
        assertTrue(tempFiles(dir).isEmpty())
        assertTrue(targetDir.isDirectory)
        assertEquals("keep", child.readText())
        store.close()
    }

    @Test
    fun injectedWriteFailureCleansTempAndKeepsOriginal() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        store.put("boots", "1")
        store.flush()
        val original = stateFile(dir).readText()
        store.close()

        val ops = FaultyOps(failWrite = true)
        val failing = StateStore(stateFile(dir), ops)
        failing.open()
        failing.put("boots", "2")
        assertThrows(IOException::class.java) { failing.flush() }
        assertTrue(tempFiles(dir).isEmpty())
        assertEquals(original, stateFile(dir).readText())
        failing.close()
    }

    @Test
    fun invalidEntryRejectedOnPut() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        assertThrows(IllegalArgumentException::class.java) { store.put("boots", "not-json") }
        assertThrows(IllegalArgumentException::class.java) { store.put("lastBoot", "{\"at\":1}") }
        assertThrows(IllegalArgumentException::class.java) { store.put("lastStop", "{\"at\":1,\"bootCount\":-1}") }
        assertThrows(IllegalArgumentException::class.java) { store.put("", "1") }
        assertNull(store.get("boots"))
        store.put("boots", "2")
        store.put("lastStop", "{\"at\":5,\"bootCount\":2}")
        assertTrue(JSONObject(store.flush()).getBoolean("ok"))
        store.close()

        val reopened = StateStore(stateFile(dir))
        assertEquals(StateStore.LoadStatus.LOADED, reopened.open().status)
        assertEquals("2", reopened.get("boots"))
        reopened.close()
    }

    @Test
    fun emptyAndTruncatedFilesAreCorrupt() {
        val cases = listOf("empty" to "", "blank" to "   \n", "truncated" to "{\"version\":1,\"entries\":{")
        for ((name, content) in cases) {
            val dir = temp.newFolder(name)
            stateFile(dir).writeText(content)
            val store = StateStore(stateFile(dir))
            val load = store.open()
            assertEquals(name, StateStore.LoadStatus.CORRUPT, load.status)
            assertTrue(name, load.degraded)
            assertNotNull(name, load.backupPath)
            store.close()
        }
    }

    @Test
    fun oversizedFileIsRejectedReadOnlyWithoutOverwrite() {
        val dir = temp.newFolder("data")
        val oversized = "x".repeat((StateStore.MAX_STATE_BYTES + 1).toInt())
        stateFile(dir).writeText(oversized)
        val store = StateStore(stateFile(dir))
        val load = store.open()
        assertEquals(StateStore.LoadStatus.IO_ERROR, load.status)
        assertTrue(load.readOnly)
        assertTrue(load.reason!!.contains("too large"))
        assertEquals(oversized.length.toLong(), stateFile(dir).length())
        assertTrue(corruptBackups(dir).isEmpty())
        assertThrows(IllegalStateException::class.java) { store.flush() }
        store.close()
    }

    @Test
    fun concurrentFlushSerializesWrites() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        val pool = Executors.newFixedThreadPool(4)
        val errors = Collections.synchronizedList(mutableListOf<Throwable>())
        val tasks = (0 until 4).map { worker ->
            pool.submit {
                for (round in 0 until 10) {
                    try {
                        store.put("boots", "${worker * 10 + round}")
                        store.flush()
                    } catch (error: Throwable) {
                        errors.add(error)
                    }
                }
            }
        }
        tasks.forEach { it.get() }
        pool.shutdown()
        assertTrue(errors.toString(), errors.isEmpty())
        store.close()

        val reopened = StateStore(stateFile(dir))
        assertEquals(StateStore.LoadStatus.LOADED, reopened.open().status)
        assertNotNull(reopened.get("boots"))
        reopened.close()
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

    @Test
    fun oversizedSerializedStateIsRejectedBeforeWritingAndKeepsPreviousState() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        store.put("boots", "7")
        store.flush()
        val beforePrimary = stateFile(dir).readText()
        val beforeBackup = File(dir, "${HostLifecycle.STATE_FILE}.bak").readText()

        store.put("custom", "\"" + "x".repeat(1_100_000) + "\"")
        val error = assertThrows(IllegalStateException::class.java) { store.flush() }
        assertTrue(error.message!!.contains("above the"))
        assertTrue(error.message!!.contains("remove entries"))

        // Nothing was written: primary and backup keep the previous readable state.
        assertEquals(beforePrimary, stateFile(dir).readText())
        assertEquals(beforeBackup, File(dir, "${HostLifecycle.STATE_FILE}.bak").readText())
        assertTrue(tempFiles(dir).isEmpty())
        assertFalse(store.isReadOnly)

        // The error is bounded: after shrinking the state the store stays writable.
        store.remove("custom")
        store.flush()
        store.close()
        val reopened = StateStore(stateFile(dir))
        assertEquals(StateStore.LoadStatus.LOADED, reopened.open().status)
        assertEquals("7", reopened.get("boots"))
        reopened.close()
    }

    @Test
    fun serializedStateExactlyAtLimitFlushesAndRereads() {
        val dir = temp.newFolder("data")
        val store = StateStore(stateFile(dir))
        store.open()
        var padding = "x".repeat(1_050_000)
        store.put("custom", "\"" + padding + "\"")
        while (true) {
            try {
                store.flush()
                break
            } catch (error: IllegalStateException) {
                val match = Regex("is (\\d+) bytes, above").find(error.message!!)
                    ?: throw AssertionError("unexpected rejection: ${error.message}")
                val actual = match.groupValues[1].toLong()
                val over = (actual - StateStore.MAX_STATE_BYTES).toInt()
                assertTrue("oversized state must be rejected before writing: ${error.message}", over > 0)
                // Each 'x' serializes to exactly one UTF-8 byte, so shrinking the
                // padding by `over` lands the next flush exactly on the limit.
                padding = padding.dropLast(over)
                store.put("custom", "\"" + padding + "\"")
            }
        }
        store.close()

        val reopened = StateStore(stateFile(dir))
        val load = reopened.open()
        assertEquals(StateStore.LoadStatus.LOADED, load.status)
        assertFalse(load.readOnly)
        assertEquals("\"" + padding + "\"", reopened.get("custom"))
        assertEquals(StateStore.MAX_STATE_BYTES, stateFile(dir).length())
        reopened.close()
    }

    @Test
    fun multiByteUtf8ContentBeyondLimitIsRejectedByByteCount() {
        val cases = listOf(
            "cjk" to "\u4e2d".repeat(360_000), // 3 bytes per char: 1,080,000 bytes but only 360,000 chars
            "emoji" to "\uD83D\uDE00".repeat(300_000), // 4 bytes per char: 1,200,000 bytes but only 300,000 chars
        )
        for ((name, payload) in cases) {
            val dir = temp.newFolder("utf8-$name")
            val store = StateStore(stateFile(dir))
            store.open()
            store.put("boots", "3")
            store.flush()
            val beforePrimary = stateFile(dir).readText()
            store.put("custom", "\"" + payload + "\"")
            val error = assertThrows(IllegalStateException::class.java) { store.flush() }
            val bytes = Regex("is (\\d+) bytes, above").find(error.message!!)!!.groupValues[1].toLong()
            assertTrue("$name: byte count must exceed the limit", bytes > StateStore.MAX_STATE_BYTES)
            assertTrue(
                "$name: char count alone would fit under the limit",
                payload.length < StateStore.MAX_STATE_BYTES,
            )
            assertEquals("$name: primary file untouched", beforePrimary, stateFile(dir).readText())
            assertTrue("$name: no temp files left behind", tempFiles(dir).isEmpty())
            store.close()
        }
    }
}
