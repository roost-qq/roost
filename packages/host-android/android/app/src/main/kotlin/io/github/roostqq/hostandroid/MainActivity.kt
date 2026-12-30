// SPDX-License-Identifier: MPL-2.0
package io.github.roostqq.hostandroid

import android.app.Activity
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

/**
 * Minimal Android wiring: onCreate starts the host lifecycle, buttons exercise
 * ping/stop, and onDestroy stops the lifecycle (idempotent).
 */
class MainActivity : Activity() {
    private lateinit var statusView: TextView

    private val lifecycle: HostLifecycle
        get() = (application as HostAndroidApp).hostLifecycle

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Log.i(HOST_ANDROID_TAG, "HOST-ANDROID-ACTIVITY onCreate")
        statusView = TextView(this).apply {
            textSize = 14f
            gravity = Gravity.START
        }
        val pingButton = Button(this).apply {
            text = "Ping"
            setOnClickListener { runPing() }
        }
        val stopButton = Button(this).apply {
            text = "Stop"
            setOnClickListener { runStop() }
        }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(32, 48, 32, 48)
            addView(statusView)
            addView(pingButton)
            addView(stopButton)
        }
        setContentView(root)
        startHost()
    }

    private fun startHost() {
        try {
            val report = lifecycle.start()
            statusView.text = "RUNNING\n$report"
        } catch (error: Throwable) {
            Log.e(HOST_ANDROID_TAG, "HOST-ANDROID-ERROR activity start: ${error.message}", error)
            statusView.text = "FAILED: ${error.message}"
        }
    }

    private fun runPing() {
        try {
            val pong = lifecycle.ping("activity-button")
            statusView.text = "PONG\n$pong"
        } catch (error: Throwable) {
            Log.e(HOST_ANDROID_TAG, "HOST-ANDROID-ERROR ping: ${error.message}", error)
        }
    }

    private fun runStop() {
        try {
            val report = lifecycle.stop()
            statusView.text = "STOPPED\n${report ?: "already stopped"}"
        } catch (error: Throwable) {
            Log.e(HOST_ANDROID_TAG, "HOST-ANDROID-ERROR stop: ${error.message}", error)
        }
    }

    override fun onDestroy() {
        Log.i(HOST_ANDROID_TAG, "HOST-ANDROID-ACTIVITY onDestroy")
        try {
            lifecycle.stop()
        } catch (error: Throwable) {
            Log.e(HOST_ANDROID_TAG, "HOST-ANDROID-ERROR activity stop: ${error.message}", error)
        }
        super.onDestroy()
    }
}
