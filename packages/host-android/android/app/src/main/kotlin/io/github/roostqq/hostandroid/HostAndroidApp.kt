// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import android.app.Application
import android.content.Context
import android.os.Build
import android.util.Log
import java.io.File

const val HOST_ANDROID_TAG = "RoostHostAndroid"

class AssetKernelSources(private val context: Context) : KernelSources {
    override val kernelBundle: String get() = readAsset("roost/kernel.bundle.js")
    override val shell: String get() = readAsset("roost/shell.js")

    private fun readAsset(path: String): String =
        context.assets.open(path).bufferedReader(Charsets.UTF_8).use { it.readText() }
}

class HostAndroidApp : Application() {
    val hostDataDir: File get() = File(filesDir, "roost")

    val hostLifecycle: HostLifecycle by lazy {
        HostLifecycle(
            dataDir = hostDataDir,
            engineFactory = { QuickJsKernelEngine(AssetKernelSources(applicationContext)) },
            logger = { message -> Log.i(HOST_ANDROID_TAG, message) },
            arch = Build.SUPPORTED_ABIS.firstOrNull() ?: "unknown",
        )
    }

    override fun onCreate() {
        super.onCreate()
        Log.i(HOST_ANDROID_TAG, "HOST-ANDROID-APP onCreate dataDir=${hostDataDir.absolutePath}")
    }
}
