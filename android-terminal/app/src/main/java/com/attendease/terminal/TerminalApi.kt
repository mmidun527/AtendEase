package com.attendease.terminal

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/** HTTPS client for the existing AtendEase FastAPI backend. */
object TerminalApi {
    private const val BASE_URL = "https://atendease-api.onrender.com"

    fun login(username: String, password: String, deviceId: String, deviceName: String): JSONObject {
        val body = JSONObject().apply {
            put("username", username); put("password", password)
            put("client_type", "android_terminal"); put("device_id", deviceId); put("device_name", deviceName)
        }
        return request("/api/auth/login", "POST", null, body)
    }
    fun me(token: String): JSONObject = request("/api/auth/me", "GET", token, null)
    fun offlineBundle(token: String): JSONObject = request("/api/terminal/offline-bundle", "GET", token, null)
    fun logout(token: String): JSONObject = request("/api/auth/logout", "POST", token, JSONObject())

    private fun request(path: String, method: String, token: String?, body: JSONObject?): JSONObject {
        val connection = (URL(BASE_URL + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method; connectTimeout = 15000; readTimeout = 20000
            setRequestProperty("Accept", "application/json")
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) { doOutput = true; setRequestProperty("Content-Type", "application/json; charset=utf-8") }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val raw = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }.orEmpty()
            val json = if (raw.isBlank()) JSONObject() else JSONObject(raw)
            if (code !in 200..299) {
                val detail = json.opt("detail")
                val message = if (detail is JSONObject) detail.optString("message") else detail?.toString()
                throw IllegalStateException(message?.takeIf { it.isNotBlank() } ?: "Request failed ($code)")
            }
            return json
        } finally { connection.disconnect() }
    }
}
