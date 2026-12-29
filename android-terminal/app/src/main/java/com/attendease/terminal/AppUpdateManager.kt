package com.attendease.terminal

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ExecutorService

/**
 * GitHub Releases based updater. It never changes attendance data or app credentials.
 * Installation is always confirmed by Android's package installer.
 */
object AppUpdateManager {
    private const val MANIFEST_URL =
        "https://github.com/mmidun527/AtendEase/releases/latest/download/update.json"
    private const val APK_FILE_NAME = "AtendEase-terminal.apk"

    fun check(activity: Activity, executor: ExecutorService, onStatus: (String) -> Unit, showUpToDateDialog: Boolean = true, silentFailure: Boolean = false) {
        executor.execute {
            try {
                onStatus("Checking for app updates…")
                val manifest = JSONObject(readUrl(MANIFEST_URL))
                val latestCode = manifest.getInt("versionCode")
                val latestName = manifest.getString("versionName")
                val current = if (Build.VERSION.SDK_INT >= 28) {
                    activity.packageManager.getPackageInfo(activity.packageName, 0).longVersionCode.toInt()
                } else {
                    @Suppress("DEPRECATION")
                    activity.packageManager.getPackageInfo(activity.packageName, 0).versionCode
                }
                activity.runOnUiThread {
                    if (latestCode <= current) {
                        onStatus("AtendEase is up to date.")
                        if (showUpToDateDialog) {
                            AlertDialog.Builder(activity)
                                .setTitle("You're up to date")
                                .setMessage("Installed version: ${activity.packageManager.getPackageInfo(activity.packageName, 0).versionName}")
                                .setPositiveButton("OK", null).show()
                        }
                    } else {
                        onStatus("Update available: v$latestName")
                        AlertDialog.Builder(activity)
                            .setTitle("AtendEase update available")
                            .setMessage(manifest.optString("releaseNotes", "Version $latestName is available.") +
                                "\n\nInstalled version: ${activity.packageManager.getPackageInfo(activity.packageName, 0).versionName}" +
                                "\nLatest version: $latestName")
                            .setNegativeButton("Later", null)
                            .setPositiveButton("Download") { _, _ ->
                                downloadAndInstall(activity, executor, manifest, onStatus)
                            }.show()
                    }
                }
            } catch (error: Exception) {
                activity.runOnUiThread {
                    onStatus("Update check failed.")
                    if (!silentFailure) {
                        AlertDialog.Builder(activity)
                            .setTitle("Couldn't check for updates")
                            .setMessage(error.message ?: "Please try again when internet is available.")
                            .setPositiveButton("OK", null).show()
                    }
                }
            }
        }
    }

    private fun downloadAndInstall(
        activity: Activity,
        executor: ExecutorService,
        manifest: JSONObject,
        onStatus: (String) -> Unit
    ) {
        executor.execute {
            var connection: HttpURLConnection? = null
            try {
                onStatus("Downloading AtendEase update…")
                val expectedHash = manifest.getString("sha256").lowercase()
                require(expectedHash.matches(Regex("[a-f0-9]{64}"))) { "The release checksum is invalid." }
                val apkUrl = manifest.getString("apkUrl")
                connection = (URL(apkUrl).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 20000
                    readTimeout = 60000
                    instanceFollowRedirects = true
                    requestMethod = "GET"
                }
                connection.connect()
                require(connection.responseCode in 200..299) { "APK download failed (HTTP ${connection.responseCode})." }
                val directory = File(activity.cacheDir, "updates").apply { mkdirs() }
                val apk = File(directory, APK_FILE_NAME)
                val temporary = File(directory, "$APK_FILE_NAME.download")
                connection.inputStream.use { input ->
                    temporary.outputStream().use { output -> input.copyTo(output) }
                }
                val actualHash = MessageDigest.getInstance("SHA-256")
                    .digest(temporary.readBytes()).joinToString("") { "%02x".format(it) }
                require(actualHash == expectedHash) { "Downloaded APK failed SHA-256 verification. It was not installed." }
                if (apk.exists()) apk.delete()
                require(temporary.renameTo(apk)) { "Could not prepare the downloaded update." }
                activity.runOnUiThread {
                    onStatus("Download verified. Preparing Android installer…")
                    install(activity, apk)
                }
            } catch (error: Exception) {
                activity.runOnUiThread {
                    onStatus("Update download failed.")
                    AlertDialog.Builder(activity)
                        .setTitle("Update could not be installed")
                        .setMessage(error.message ?: "Please try again.")
                        .setPositiveButton("OK", null).show()
                }
            } finally {
                connection?.disconnect()
            }
        }
    }

    private fun install(activity: Activity, apk: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()) {
            AlertDialog.Builder(activity)
                .setTitle("Allow app updates")
                .setMessage("Allow AtendEase to install updates. Android will return you here after this setting.")
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Open settings") { _, _ ->
                    val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}"))
                    activity.startActivity(intent)
                }.show()
            return
        }
        val uri = FileProvider.getUriForFile(
            activity, "${activity.packageName}.fileprovider", apk
        )
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        activity.startActivity(intent)
    }

    private fun readUrl(address: String): String {
        val connection = (URL(address).openConnection() as HttpURLConnection).apply {
            connectTimeout = 15000
            readTimeout = 20000
            instanceFollowRedirects = true
            requestMethod = "GET"
        }
        return try {
            require(connection.responseCode in 200..299) {
                "Update server returned HTTP ${connection.responseCode}. A release may not have been published yet."
            }
            connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }
}
