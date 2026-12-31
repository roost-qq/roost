// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.StandardCopyOption
import java.util.UUID
import org.json.JSONObject

/**
 * Versioned JSON key/value store backed by a file in the app-private data dir.
 *
 * Writes are atomic (unique temp file + fsync + rename) with a `.bak` copy.
 * Reads distinguish missing, valid, corrupt, I/O failure and future-version
 * states. Only corrupt state is quarantined and replaced with defaults; I/O
 * failures, future versions and failed quarantine backups keep the original
 * file and put the store into read-only mode (writes are rejected).
 */
class StateStore internal constructor(
    private val file: File,
    private val ops: StoreFileOps,
) {
    constructor(file: File) : this(file, DefaultStoreFileOps())

    enum class LoadStatus { MISSING, LOADED, RECOVERED_FROM_BACKUP, CORRUPT, IO_ERROR, FUTURE_VERSION }

    data class LoadResult(
        val status: LoadStatus,
        val entries: Int,
        val degraded: Boolean,
        val readOnly: Boolean = false,
        val reason: String? = null,
        val backupPath: String? = null,
    )

    private data class SerializedState(val text: String, val updatedAt: Long)

    private data class QuarantineResult(val path: String?, val error: String?)

    private val backupFile = File(file.parentFile, file.name + ".bak")
    private val entries = LinkedHashMap<String, String>()
    private var opened = false
    private var closed = false
    private var status: LoadStatus = LoadStatus.MISSING
    private var degraded = false
    private var readOnly = false
    private var reason: String? = null
    private var backupPath: String? = null

    var isClosed: Boolean = false
        private set

    val isReadOnly: Boolean get() = readOnly
    val loadStatus: LoadStatus get() = status
    val readOnlyReason: String? get() = reason

    @Synchronized
    fun open(): LoadResult {
        check(!closed) { "store: closed" }
        opened = true
        resetState()
        when (val outcome = loadFile(file)) {
            is Parsed.Valid -> applyLoaded(outcome.values, LoadStatus.LOADED)
            is Parsed.Missing -> openMissingPrimary()
            is Parsed.IoError -> enterReadOnly(LoadStatus.IO_ERROR, outcome.reason)
            is Parsed.FutureVersion -> enterReadOnly(LoadStatus.FUTURE_VERSION, "unsupported future version ${outcome.version} > $FORMAT_VERSION")
            is Parsed.Corrupt -> openCorruptPrimary(outcome)
        }
        return LoadResult(status, entries.size, degraded, readOnly, reason, backupPath)
    }

    @Synchronized
    fun get(key: String): String? {
        requireOpen()
        return entries[key]
    }

    @Synchronized
    fun put(key: String, valueJson: String) {
        requireOpen()
        requireWritable()
        if (key.isEmpty()) throw IllegalArgumentException("store: empty key")
        val problem = StateSchema.validateEntry(StateEntry(key, valueJson))
        if (problem != null) throw IllegalArgumentException("store: invalid value for key '$key': $problem")
        entries[key] = valueJson
    }

    @Synchronized
    fun remove(key: String) {
        requireOpen()
        requireWritable()
        entries.remove(key)
    }

    @Synchronized
    fun flush(): String {
        requireOpen()
        requireWritable()
        val problem = StateSchema.validateEntries(entries)
        if (problem != null) throw IllegalStateException("store: refusing to persist invalid state: $problem")
        val state = serialize()
        verifySerialized(state)
        // The reader rejects files above MAX_STATE_BYTES (DefaultStoreFileOps.read),
        // so a larger state must never reach disk: both the primary file and the
        // backup would be unreadable after restart. Check before any write and
        // keep the previous readable state (main and backup) untouched.
        val byteSize = state.text.toByteArray(Charsets.UTF_8).size.toLong()
        if (byteSize > MAX_STATE_BYTES) {
            throw IllegalStateException(
                "store: serialized state is $byteSize bytes, above the ${MAX_STATE_BYTES} byte limit; " +
                    "remove entries before flushing (nothing was written)",
            )
        }
        ops.writeAtomic(file, state.text)
        ops.writeAtomic(backupFile, state.text)
        return JSONObject()
            .put("ok", true)
            .put("entries", entries.size)
            .put("status", status.name)
            .put("degraded", degraded)
            .put("readOnly", readOnly)
            .put("updatedAt", state.updatedAt)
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
        .put("readOnly", readOnly)
        .put("reason", reason ?: JSONObject.NULL)
        .put("closed", isClosed)
        .toString()

    @Synchronized
    fun close() {
        closed = true
        isClosed = true
        opened = false
        entries.clear()
    }

    private fun resetState() {
        entries.clear()
        status = LoadStatus.MISSING
        degraded = false
        readOnly = false
        reason = null
        backupPath = null
    }

    private fun applyLoaded(values: Map<String, String>, newStatus: LoadStatus) {
        entries.clear()
        entries.putAll(values)
        status = newStatus
    }

    private fun enterReadOnly(newStatus: LoadStatus, readOnlyReason: String) {
        entries.clear()
        status = newStatus
        degraded = true
        readOnly = true
        reason = readOnlyReason
    }

    private fun openMissingPrimary() {
        when (val backup = loadFile(backupFile)) {
            is Parsed.Valid -> applyLoaded(backup.values, LoadStatus.RECOVERED_FROM_BACKUP)
            is Parsed.Missing -> status = LoadStatus.MISSING
            is Parsed.Corrupt -> {
                status = LoadStatus.MISSING
                degraded = true
                reason = "backup corrupt: ${backup.reason}"
            }
            is Parsed.IoError -> enterReadOnly(LoadStatus.IO_ERROR, "backup read failed: ${backup.reason}")
            is Parsed.FutureVersion -> enterReadOnly(LoadStatus.FUTURE_VERSION, backupFutureReason(backup))
        }
    }

    private fun openCorruptPrimary(corrupt: Parsed.Corrupt) {
        val quarantine = quarantinePrimary()
        if (quarantine.error != null) {
            enterReadOnly(LoadStatus.CORRUPT, "corrupt state (${corrupt.reason}); backup failed: ${quarantine.error}")
            return
        }
        backupPath = quarantine.path
        degraded = true
        when (val backup = loadFile(backupFile)) {
            is Parsed.Valid -> applyLoaded(backup.values, LoadStatus.RECOVERED_FROM_BACKUP)
            is Parsed.Missing -> {
                status = LoadStatus.CORRUPT
                reason = "corrupt state (${corrupt.reason})"
            }
            is Parsed.Corrupt -> {
                status = LoadStatus.CORRUPT
                reason = "corrupt state (${corrupt.reason}); backup corrupt"
            }
            is Parsed.IoError -> enterReadOnly(LoadStatus.IO_ERROR, "backup read failed: ${backup.reason}")
            is Parsed.FutureVersion -> enterReadOnly(LoadStatus.FUTURE_VERSION, backupFutureReason(backup))
        }
    }

    private fun backupFutureReason(future: Parsed.FutureVersion): String =
        "backup has future version ${future.version} > $FORMAT_VERSION"

    private fun requireOpen() {
        check(opened && !closed) { "store: not open" }
    }

    private fun requireWritable() {
        if (readOnly) throw IllegalStateException("store: read-only (${status.name}): ${reason ?: "writes disabled"}")
    }

    private fun serialize(): SerializedState {
        val updatedAt = System.currentTimeMillis()
        val entriesObject = JSONObject()
        for ((key, value) in entries) entriesObject.put(key, value)
        val text = JSONObject()
            .put("version", FORMAT_VERSION)
            .put("updatedAt", updatedAt)
            .put("entries", entriesObject)
            .toString()
        return SerializedState(text, updatedAt)
    }

    private fun verifySerialized(state: SerializedState) {
        val parsed = try {
            StrictJson(state.text).parse()
        } catch (error: JsonSyntaxException) {
            throw IllegalStateException("store: serialized state is not valid JSON")
        }
        val root = parsed as? Map<*, *> ?: throw IllegalStateException("store: serialized state is not an object")
        if (root["version"] != FORMAT_VERSION.toLong()) {
            throw IllegalStateException("store: serialized state failed verification")
        }
    }

    private sealed class Parsed {
        data class Valid(val values: Map<String, String>) : Parsed()
        data class Corrupt(val reason: String) : Parsed()
        data class IoError(val reason: String) : Parsed()
        data class FutureVersion(val version: Long) : Parsed()
        object Missing : Parsed()
    }

    private fun loadFile(target: File): Parsed {
        return when (val read = ops.read(target)) {
            is FileRead.Missing -> Parsed.Missing
            is FileRead.Failed -> Parsed.IoError(read.reason)
            is FileRead.Text -> parseState(read)
        }
    }

    private fun parseState(read: FileRead.Text): Parsed {
        if (read.text.isBlank()) return Parsed.Corrupt("empty file")
        val root = try {
            StrictJson(read.text).parse()
        } catch (error: JsonSyntaxException) {
            return Parsed.Corrupt("parse error: ${error.message}")
        }
        val map = root as? Map<*, *> ?: return Parsed.Corrupt("root is not a JSON object")
        return parseStateMap(map)
    }

    private fun parseStateMap(map: Map<*, *>): Parsed {
        val versionProblem = checkVersion(map["version"])
        if (versionProblem != null) return versionProblem
        val entriesObject = map["entries"] as? Map<*, *> ?: return Parsed.Corrupt("entries missing or not an object")
        val values = parseEntries(entriesObject) ?: return Parsed.Corrupt("entry value is not a string")
        val problem = StateSchema.validateEntries(values)
        if (problem != null) return Parsed.Corrupt(problem)
        return Parsed.Valid(values)
    }

    private fun checkVersion(version: Any?): Parsed? {
        if (version !is Long) return Parsed.Corrupt("unsupported version")
        if (version > FORMAT_VERSION.toLong()) return Parsed.FutureVersion(version)
        if (version != FORMAT_VERSION.toLong()) return Parsed.Corrupt("unsupported version")
        return null
    }

    private fun parseEntries(entriesObject: Map<*, *>): Map<String, String>? {
        val values = LinkedHashMap<String, String>()
        for ((key, value) in entriesObject) {
            if (key !is String || value !is String) return null
            values[key] = value
        }
        return values
    }

    private fun quarantinePrimary(): QuarantineResult {
        if (!file.exists()) return QuarantineResult(null, "source file missing")
        for (attempt in 0 until QUARANTINE_ATTEMPTS) {
            val target = quarantineTarget(attempt)
            try {
                ops.copy(file, target)
                return QuarantineResult(target.path, null)
            } catch (error: FileAlreadyExistsException) {
                // Name collision: try the next unique suffix.
            } catch (error: Exception) {
                target.delete()
                return QuarantineResult(null, describe(error))
            }
        }
        return QuarantineResult(null, "cannot allocate unique backup name")
    }

    private fun quarantineTarget(attempt: Int): File {
        val stamp = System.currentTimeMillis()
        val suffix = if (attempt == 0) "$stamp" else "$stamp-$attempt"
        return File(file.parentFile, "${file.name}.corrupt-$suffix")
    }

    private fun describe(error: Exception): String = error.message ?: error.javaClass.simpleName

    companion object {
        const val FORMAT_VERSION = 1
        const val MAX_STATE_BYTES = 1_048_576L
        private const val QUARANTINE_ATTEMPTS = 100
    }
}

internal sealed class FileRead {
    object Missing : FileRead()
    data class Text(val text: String) : FileRead()
    data class Failed(val reason: String) : FileRead()
}

internal interface StoreFileOps {
    fun read(target: File): FileRead
    fun copy(source: File, target: File)
    fun writeAtomic(target: File, text: String)
}

internal class DefaultStoreFileOps : StoreFileOps {
    override fun read(target: File): FileRead {
        return try {
            val path = target.toPath()
            val size = Files.size(path)
            if (size > StateStore.MAX_STATE_BYTES) return FileRead.Failed("file too large ($size bytes)")
            FileRead.Text(String(Files.readAllBytes(path), Charsets.UTF_8))
        } catch (error: NoSuchFileException) {
            FileRead.Missing
        } catch (error: IOException) {
            FileRead.Failed(error.message ?: error.javaClass.simpleName)
        } catch (error: SecurityException) {
            FileRead.Failed(error.message ?: error.javaClass.simpleName)
        }
    }

    override fun copy(source: File, target: File) {
        Files.copy(source.toPath(), target.toPath())
    }

    override fun writeAtomic(target: File, text: String) {
        val parent = target.parentFile ?: throw IOException("store: no parent for ${target.name}")
        if (!parent.exists() && !parent.mkdirs()) throw IOException("store: cannot create ${parent.path}")
        val temp = File(parent, target.name + "." + UUID.randomUUID().toString() + ".tmp")
        try {
            FileOutputStream(temp).use { out ->
                out.write(text.toByteArray(Charsets.UTF_8))
                out.flush()
                out.fd.sync()
            }
            moveReplacing(temp, target)
        } finally {
            deleteQuietly(temp)
        }
    }

    private fun moveReplacing(temp: File, target: File) {
        try {
            Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE)
        } catch (error: AtomicMoveNotSupportedException) {
            Files.move(temp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
        }
    }

    private fun deleteQuietly(temp: File) {
        try {
            Files.deleteIfExists(temp.toPath())
        } catch (error: IOException) {
            // Best-effort cleanup; the original target is untouched.
        }
    }
}

internal class JsonSyntaxException(message: String) : Exception(message)

internal class StrictJson(private val text: String) {
    private var pos = 0
    private var depth = 0
    private var numberStart = 0

    fun parse(): Any? {
        skipWhitespace()
        val value = parseValue()
        skipWhitespace()
        if (pos != text.length) throw JsonSyntaxException("trailing characters at $pos")
        return value
    }

    private fun parseValue(): Any? {
        skipWhitespace()
        if (pos >= text.length) throw JsonSyntaxException("unexpected end of input")
        val ch = text[pos]
        if (ch == '{') return parseObject()
        if (ch == '[') return parseArray()
        if (ch == '"') return parseString()
        if (ch == '-' || ch in '0'..'9') return parseNumber()
        return parseKeyword(ch)
    }

    private fun parseKeyword(ch: Char): Any? {
        if (ch == 't' && text.startsWith("true", pos)) {
            pos += 4
            return true
        }
        if (ch == 'f' && text.startsWith("false", pos)) {
            pos += 5
            return false
        }
        if (ch == 'n' && text.startsWith("null", pos)) {
            pos += 4
            return null
        }
        throw JsonSyntaxException("unexpected token at $pos")
    }

    private fun parseObject(): Map<String, Any?> {
        enterContainer()
        val result = LinkedHashMap<String, Any?>()
        skipWhitespace()
        if (consumeIf('}')) return leaveContainer(result)
        while (true) {
            parseMember(result)
            skipWhitespace()
            if (consumeIf('}')) return leaveContainer(result)
            expectChar(',')
        }
    }

    private fun parseMember(result: MutableMap<String, Any?>) {
        skipWhitespace()
        if (peek() != '"') throw JsonSyntaxException("expected object key at $pos")
        val key = parseString()
        skipWhitespace()
        expectChar(':')
        result[key] = parseValue()
    }

    private fun parseArray(): List<Any?> {
        enterContainer()
        val result = ArrayList<Any?>()
        skipWhitespace()
        if (consumeIf(']')) return leaveContainer(result)
        while (true) {
            result.add(parseValue())
            skipWhitespace()
            if (consumeIf(']')) return leaveContainer(result)
            expectChar(',')
        }
    }

    private fun parseString(): String {
        pos += 1
        val builder = StringBuilder()
        while (pos < text.length) {
            val ch = text[pos]
            pos += 1
            if (ch == '"') return builder.toString()
            if (ch == '\\') {
                builder.append(parseEscape())
                continue
            }
            if (ch < ' ') throw JsonSyntaxException("unescaped control character at ${pos - 1}")
            builder.append(ch)
        }
        throw JsonSyntaxException("unterminated string")
    }

    private fun parseEscape(): String {
        if (pos >= text.length) throw JsonSyntaxException("unterminated escape")
        val ch = text[pos]
        pos += 1
        if (ch == 'u') return parseUnicodeEscape()
        return ESCAPES[ch] ?: throw JsonSyntaxException("invalid escape at ${pos - 1}")
    }

    private fun parseUnicodeEscape(): String {
        if (pos + 4 > text.length) throw JsonSyntaxException("short unicode escape at $pos")
        val hex = text.substring(pos, pos + 4)
        val code = hex.toIntOrNull(16) ?: throw JsonSyntaxException("invalid unicode escape at $pos")
        pos += 4
        return code.toChar().toString()
    }

    private fun parseNumber(): Any {
        numberStart = pos
        consumeSign()
        consumeIntegerPart()
        val fractional = consumeFraction() or consumeExponent()
        val token = text.substring(numberStart, pos)
        if (!fractional) {
            val longValue = token.toLongOrNull()
            if (longValue != null) return longValue
        }
        return finiteDouble(token)
    }

    private fun consumeSign() {
        if (peek() == '-') pos += 1
    }

    private fun consumeFraction(): Boolean {
        if (peek() != '.') return false
        pos += 1
        consumeDigits()
        return true
    }

    private fun consumeExponent(): Boolean {
        if (peek() != 'e' && peek() != 'E') return false
        pos += 1
        if (peek() == '+' || peek() == '-') pos += 1
        consumeDigits()
        return true
    }

    private fun consumeIntegerPart() {
        val first = peek()
        if (first == '0') {
            pos += 1
            if (peek() in '0'..'9') throw JsonSyntaxException("leading zero at $pos")
            return
        }
        if (first !in '1'..'9') throw JsonSyntaxException("invalid number at $pos")
        consumeDigits()
    }

    private fun consumeDigits() {
        if (peek() !in '0'..'9') throw JsonSyntaxException("expected digit at $pos")
        while (peek() in '0'..'9') pos += 1
    }

    private fun finiteDouble(token: String): Double {
        val value = token.toDoubleOrNull() ?: throw JsonSyntaxException("invalid number at $numberStart")
        if (!value.isFinite()) throw JsonSyntaxException("non-finite number at $numberStart")
        return value
    }

    private fun enterContainer() {
        pos += 1
        depth += 1
        if (depth > MAX_DEPTH) throw JsonSyntaxException("nesting too deep")
    }

    private fun <T> leaveContainer(value: T): T {
        depth -= 1
        return value
    }

    private fun peek(): Char = if (pos < text.length) text[pos] else '\u0000'

    private fun consumeIf(ch: Char): Boolean {
        if (peek() != ch) return false
        pos += 1
        return true
    }

    private fun expectChar(ch: Char) {
        if (!consumeIf(ch)) throw JsonSyntaxException("expected '$ch' at $pos")
    }

    private fun skipWhitespace() {
        while (pos < text.length && text[pos] in " \t\r\n") pos += 1
    }

    companion object {
        private const val MAX_DEPTH = 64
        private val ESCAPES = mapOf(
            '"' to "\"",
            '\\' to "\\",
            '/' to "/",
            'b' to "\b",
            'f' to "\u000c",
            'n' to "\n",
            'r' to "\r",
            't' to "\t",
        )
    }
}

internal data class StateEntry(val key: String, val raw: String)

internal object StateSchema {
    private const val KEY_BOOTS = "boots"
    private const val KEY_LAST_BOOT = "lastBoot"
    private const val KEY_LAST_STOP = "lastStop"

    fun validateEntry(entry: StateEntry): String? {
        val parsed = try {
            StrictJson(entry.raw).parse()
        } catch (error: JsonSyntaxException) {
            return "invalid JSON (${error.message})"
        }
        return when (entry.key) {
            KEY_BOOTS -> if (isNonNegativeInteger(parsed)) null else "expected non-negative integer"
            KEY_LAST_BOOT -> validateLastBoot(parsed)
            KEY_LAST_STOP -> validateLastStop(parsed)
            else -> null
        }
    }

    fun validateEntries(entries: Map<String, String>): String? {
        for ((key, raw) in entries) {
            val problem = validateEntry(StateEntry(key, raw))
            if (problem != null) return "entry '$key': $problem"
        }
        return null
    }

    private fun validateLastBoot(value: Any?): String? {
        val map = value as? Map<*, *> ?: return "expected object"
        if (!isNonNegativeNumber(map["at"])) return "at must be a non-negative number"
        val uuid = map["uuid"]
        if (uuid !is String || uuid.isEmpty()) return "uuid must be a non-empty string"
        if (!isNonNegativeInteger(map["bootCount"])) return "bootCount must be a non-negative integer"
        return null
    }

    private fun validateLastStop(value: Any?): String? {
        val map = value as? Map<*, *> ?: return "expected object"
        if (!isNonNegativeNumber(map["at"])) return "at must be a non-negative number"
        if (!isNonNegativeInteger(map["bootCount"])) return "bootCount must be a non-negative integer"
        return null
    }

    private fun isNonNegativeNumber(value: Any?): Boolean = when (value) {
        is Long -> value >= 0
        is Double -> value.isFinite() && value >= 0
        else -> false
    }

    private fun isNonNegativeInteger(value: Any?): Boolean = when (value) {
        is Long -> value >= 0
        is Double -> value.isFinite() && value >= 0 && value == Math.floor(value)
        else -> false
    }
}
