// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File

interface KernelSources {
    val kernelBundle: String
    val shell: String
}

class FileKernelSources(private val bundleFile: File, private val shellFile: File) : KernelSources {
    override val kernelBundle: String get() = bundleFile.readText(Charsets.UTF_8)
    override val shell: String get() = shellFile.readText(Charsets.UTF_8)
}

interface KernelEngine {
    val engineName: String
    val engineVersion: String
    val isClosed: Boolean
    fun start(store: StateStore, host: HostBridge): String
    fun ping(message: String): String
    fun stop(): String
    fun close()
}
