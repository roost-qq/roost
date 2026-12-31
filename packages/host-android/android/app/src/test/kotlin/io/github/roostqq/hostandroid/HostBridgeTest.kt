// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class HostBridgeTest {
    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun fileOperationsStayInsideDataDir() {
        val dir = temp.newFolder("data")
        val host = HostBridge(dir, arch = "x86_64")
        assertEquals("x86_64", host.arch)
        assertEquals(dir.absolutePath, host.dataDirPath)
        assertFalse(host.exists("nested/a.txt"))
        host.mkdirp("nested/deeper")
        host.writeText("nested/a.txt", "hello")
        assertTrue(host.exists("nested/a.txt"))
        assertEquals("hello", host.readText("nested/a.txt"))
        host.writeText("nested/a.txt", "updated")
        assertEquals("updated", host.readText("nested/a.txt"))
        assertTrue(dir.walkTopDown().none { it.name.endsWith(".tmp") })
    }

    @Test
    fun failedWriteDoesNotLeaveTempFilesOrClobberTarget() {
        val dir = temp.newFolder("data")
        val host = HostBridge(dir)
        host.writeText("keep.txt", "original")
        File(dir, "blocker").writeText("file blocks directory creation")
        assertThrows(IOException::class.java) { host.writeText("blocker/child.txt", "value") }
        assertEquals("original", host.readText("keep.txt"))
        assertTrue(dir.walkTopDown().none { it.name.endsWith(".tmp") })
    }

    @Test
    fun pathTraversalIsRejected() {
        val dir = temp.newFolder("data")
        val outside = java.io.File(temp.root, "outside.txt").absolutePath
        val host = HostBridge(dir)
        assertThrows(IOException::class.java) { host.readText("../outside.txt") }
        assertThrows(IOException::class.java) { host.writeText("../outside.txt", "x") }
        assertThrows(IOException::class.java) { host.readText(outside) }
        assertThrows(IOException::class.java) { host.writeText(outside, "x") }
        assertThrows(IOException::class.java) { host.exists(outside) }
        assertThrows(IOException::class.java) { host.mkdirp("../escape") }
    }

    @Test
    fun timeUuidAndSha256MatchKnownValues() {
        val host = HostBridge(temp.newFolder("data"))
        val before = System.currentTimeMillis()
        val now = host.now()
        assertTrue(now >= before)
        val uuid = host.uuid()
        assertTrue(Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").matches(uuid))
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", host.sha256("abc"))
    }
}
