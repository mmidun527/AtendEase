package com.attendease.terminal

import android.content.Context

class TerminalConfig(context: Context) {
    private val prefs = context.getSharedPreferences("terminal_connection", Context.MODE_PRIVATE)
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
