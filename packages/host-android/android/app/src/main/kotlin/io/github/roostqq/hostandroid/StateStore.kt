// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import org.json.JSONObject

/**
 * Versioned JSON key/value store backed by a file in the app-private data dir.
 * Writes are atomic (temp + fsync + rename) with a `.bak` copy; a missing or
 * corrupt primary degrades gracefully instead of failing startup.
 */
class StateStore(private val file: File) {
    enum class LoadStatus { MISSING, LOADED, RECOVERED_FROM_BACKUP, CORRUPT }

    data class LoadResult(val status: LoadStatus, val entries: Int, val degraded: Boolean)

    private val backupFile = File(file.parentFile, file.name + ".bak")
    private val corruptFile = File(file.parentFile, file.name + ".corrupt")
    private val entries = LinkedHashMap<String, String>()
    private var opened = false
    private var closed = false
    private var status: LoadStatus = LoadStatus.MISSING
    private var degraded = false

    var isClosed: Boolean = false
        private set

    @Synchronized
    fun open(): LoadResult {
        check(!closed) { "store: closed" }
        opened = true
        entries.clear()
        when (val primary = readFile(file)) {
            is Parsed.Valid -> {
                entries.putAll(primary.values)
                status = LoadStatus.LOADED
                degraded = false
            }
            is Parsed.Missing -> {
                val backup = readFile(backupFile)
                if (backup is Parsed.Valid) {
                    entries.putAll(backup.values)
                    status = LoadStatus.RECOVERED_FROM_BACKUP
                } else {
                    status = LoadStatus.MISSING
                }
                degraded = false
            }
            is Parsed.Invalid -> {
                quarantine()
                val backup = readFile(backupFile)
                if (backup is Parsed.Valid) {
                    entries.putAll(backup.values)
                    status = LoadStatus.RECOVERED_FROM_BACKUP
                } else {
                    status = LoadStatus.CORRUPT
                }
                degraded = true
            }
        }
        return LoadResult(status, entries.size, degraded)
    }

    @Synchronized
    fun get(key: String): String? {
        requireOpen()
        return entries[key]
    }

    @Synchronized
    fun put(key: String, valueJson: String) {
        requireOpen()
        entries[key] = valueJson
    }

    @Synchronized
    fun remove(key: String) {
        requireOpen()
        entries.remove(key)
    }

    @Synchronized
    fun flush(): String {
        requireOpen()
        val updatedAt = System.currentTimeMillis()
        val text = serialize(updatedAt)
        writeAtomic(file, text)
        writeAtomic(backupFile, text)
        return JSONObject()
            .put("ok", true)
            .put("entries", entries.size)
            .put("status", status.name)
            .put("degraded", degraded)
            .put("updatedAt", updatedAt)
            .put("path", file.path)
            .toString()
    }

    @Synchronized
    fun statusJson(): String = JSONObject()
        .put("version", FORMAT_VERSION)
        .put("path", file.path)
        .put("entries", entries.size)
        .put("status", status.name)
        .put("degraded", degraded)
        .put("closed", isClosed)
        .toString()

    @Synchronized
    fun close() {
        closed = true
        isClosed = true
        opened = false
        entries.clear()
    }

    private fun requireOpen() {
        check(opened && !closed) { "store: not open" }
    }

    private fun serialize(updatedAt: Long): String {
        val entriesObject = JSONObject()
        for ((key, value) in entries) entriesObject.put(key, value)
        return JSONObject()
            .put("version", FORMAT_VERSION)
            .put("updatedAt", updatedAt)
            .put("entries", entriesObject)
            .toString()
    }

    private sealed class Parsed {
        data class Valid(val values: Map<String, String>) : Parsed()
        data class Invalid(val reason: String) : Parsed()
        object Missing : Parsed()
    }

    private fun readFile(target: File): Parsed {
        if (!target.exists()) return Parsed.Missing
        val text = readText(target)
        if (text.isBlank()) return Parsed.Invalid("empty file")
        return parseState(text)
    }

    private fun readText(target: File): String {
        return try {
            target.readText(Charsets.UTF_8)
        } catch (error: IOException) {
            ""
        }
    }

    private fun parseState(text: String): Parsed {
        return try {
            val root = JSONObject(text)
            if (root.optInt("version", -1) != FORMAT_VERSION) return Parsed.Invalid("unsupported version")
            val entriesObject = root.optJSONObject("entries") ?: return Parsed.Invalid("entries missing")
            val values = parseEntries(entriesObject) ?: return Parsed.Invalid("invalid entry value")
            Parsed.Valid(values)
        } catch (error: Exception) {
            Parsed.Invalid("parse: ${error.message}")
        }
    }

    private fun parseEntries(entriesObject: JSONObject): Map<String, String>? {
        val values = LinkedHashMap<String, String>()
        val keys = entriesObject.keys()
        while (keys.hasNext()) {
            val key = keys.next()
            val value = entriesObject.opt(key)
            if (value !is String) return null
            values[key] = value
        }
        return values
    }

    private fun quarantine() {
        try {
            if (file.exists()) file.copyTo(corruptFile, overwrite = true)
        } catch (error: IOException) {
            // Best effort: a quarantine failure must not block degraded startup.
        }
    }

    private fun writeAtomic(target: File, text: String) {
        val parent = target.parentFile ?: throw IOException("store: no parent for ${target.name}")
        if (!parent.exists() && !parent.mkdirs()) throw IOException("store: cannot create ${parent.path}")
        val temp = File(parent, target.name + ".tmp")
        FileOutputStream(temp).use { out ->
            out.write(text.toByteArray(Charsets.UTF_8))
            out.flush()
            out.fd.sync()
        }
        try {
            Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } catch (error: AtomicMoveNotSupportedException) {
            Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
    }

    companion object {
        const val FORMAT_VERSION = 1
    }
}
