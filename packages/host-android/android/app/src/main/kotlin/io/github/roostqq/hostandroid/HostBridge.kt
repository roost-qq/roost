// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.UUID

/**
 * Minimal Host API implementation for the Android shell (fs, time, uuid, sha256).
 * Pure JVM so the same class is exercised by Gradle JVM unit tests and on Android.
 */
class HostBridge(
    dataDir: File,
    val arch: String = System.getProperty("os.arch") ?: "unknown",
    private val logger: (String) -> Unit = {},
) {
    val dataDir: File = dataDir.absoluteFile
    val dataDirPath: String get() = dataDir.path

    fun now(): Long = System.currentTimeMillis()

    fun uuid(): String = UUID.randomUUID().toString()

    fun sha256(text: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it.toInt() and 0xff) }
    }

    fun resolve(relative: String): File {
        val base = dataDir.canonicalFile
        val candidate = File(relative)
        val target = (if (candidate.isAbsolute) candidate else File(base, relative)).canonicalFile
        val basePrefix = base.path + File.separator
        if (target != base && !target.path.startsWith(basePrefix)) {
            throw IOException("host: path escapes data directory: $relative")
        }
        return target
    }

    fun readText(file: String): String = resolve(file).readText(Charsets.UTF_8)

    fun writeText(file: String, text: String) {
        val target = resolve(file)
        val parent = target.parentFile ?: throw IOException("host: no parent directory for $file")
        if (!parent.exists() && !parent.mkdirs()) throw IOException("host: cannot create directory ${parent.path}")
        target.writeText(text, Charsets.UTF_8)
    }

    fun exists(file: String): Boolean = resolve(file).exists()

    fun mkdirp(dir: String) {
        val target = resolve(dir)
        if (!target.exists() && !target.mkdirs()) throw IOException("host: cannot create directory ${target.path}")
    }

    fun log(message: String) {
        logger(message)
    }
}
