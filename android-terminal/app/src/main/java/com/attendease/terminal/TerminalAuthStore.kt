package com.attendease.terminal

import android.content.Context
import android.os.Build
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.util.UUID

/** Stores terminal credentials and installation identity encrypted with an Android Keystore key. */
class TerminalAuthStore(context: Context) {
    private val prefs = EncryptedSharedPreferences.create(
        context, "attendease_terminal_secure",
        MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
    )

    @Synchronized fun deviceId(): String {
        val existing = prefs.getString(KEY_DEVICE_ID, null)
        if (!existing.isNullOrBlank()) return existing
        val generated = UUID.randomUUID().toString()
        prefs.edit().putString(KEY_DEVICE_ID, generated).apply()
        return generated
    }

    fun deviceName(): String = "${Build.MANUFACTURER} ${Build.MODEL}".take(160)
    fun token(): String? = prefs.getString(KEY_TOKEN, null)
    fun save(token: String) { prefs.edit().putString(KEY_TOKEN, token).apply() }
    fun clearToken() { prefs.edit().remove(KEY_TOKEN).apply() }

    private companion object { const val KEY_DEVICE_ID = "device_installation_id"; const val KEY_TOKEN = "terminal_access_token" }
}
