package com.attendease.terminal

import android.content.Context
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey

class TerminalConfig(context: Context) {
    private val masterKey = MasterKey.Builder(context)
        .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
        .build()
    private val prefs = EncryptedSharedPreferences.create(
        context, "terminal_connection_secure", masterKey,
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    )
    var baseUrl: String
        get() = prefs.getString("base_url", "https://YOUR-RENDER-BACKEND.onrender.com") ?: ""
        set(value) { prefs.edit().putString("base_url", value.trim().trimEnd('/')).apply() }
    var token: String?
        get() = prefs.getString("token", null)
        set(value) { prefs.edit().putString("token", value).apply() }
    var companyId: Long
        get() = prefs.getLong("company_id", 0L)
        set(value) { prefs.edit().putLong("company_id", value).apply() }
    var companyName: String
        get() = prefs.getString("company_name", "") ?: ""
        set(value) { prefs.edit().putString("company_name", value).apply() }
}
