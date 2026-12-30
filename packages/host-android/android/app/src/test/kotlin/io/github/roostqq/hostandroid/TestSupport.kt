// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import java.io.File
import org.json.JSONObject

internal object TestSupport {
    val assetsDir: File = File("src/main/assets/roost")
    val bundleFile: File get() = File(assetsDir, "kernel.bundle.js")
    val shellFile: File get() = File(assetsDir, "shell.js")

    fun realSources(): KernelSources = FileKernelSources(bundleFile, shellFile)

    fun json(text: String): JSONObject = JSONObject(text)
}
