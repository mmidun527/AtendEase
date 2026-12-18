package com.attendease.terminal

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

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

    fun offlineBundle(token: String): JSONObject {
        val connection = openConnection("/api/terminal/offline-bundle", "GET", token, null)
        try {
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val responseBytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            if (code !in 200..299) {
                val rawError = String(responseBytes, Charsets.UTF_8)
                val message = try {
                    val detail = JSONObject(rawError).opt("detail")
                    if (detail is JSONObject) detail.optString("message") else detail?.toString()
                } catch (_: Exception) { null }
                throw IllegalStateException(message?.takeIf { it.isNotBlank() } ?: "Employee data request failed ($code)")
            }

            val expectedChecksum = connection.getHeaderField("X-Content-SHA256")
                ?: throw IllegalStateException("Server did not provide the employee data checksum.")
            require(expectedChecksum.matches(Regex("(?i)[0-9a-f]{64}"))) {
                "Server returned an invalid employee data checksum."
            }
            val actualChecksum = sha256(responseBytes)
            val expectedBytes = expectedChecksum.lowercase().toByteArray(Charsets.US_ASCII)
            val actualBytes = actualChecksum.toByteArray(Charsets.US_ASCII)
            require(MessageDigest.isEqual(expectedBytes, actualBytes)) {
                "Downloaded employee data checksum is invalid."
            }

            return JSONObject(String(responseBytes, Charsets.UTF_8))
        } finally {
            connection.disconnect()
        }
    }

    fun terminalConfig(token: String): JSONObject = request("/api/terminal/config", "GET", token, null)

    fun syncOfflinePunches(token: String, events: org.json.JSONArray): JSONObject {
        val body = JSONObject().put("events", events)
        return request("/api/terminal/offline-punches/sync", "POST", token, body)
    }

    fun logout(token: String): JSONObject = request("/api/auth/logout", "POST", token, JSONObject())

    private fun request(path: String, method: String, token: String?, body: JSONObject?): JSONObject {
        val connection = openConnection(path, method, token, body)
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
        } finally {
            connection.disconnect()
        }
    }

    private fun openConnection(path: String, method: String, token: String?, body: JSONObject?): HttpURLConnection =
        (URL(BASE_URL + path).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15000
            readTimeout = 30000
            setRequestProperty("Accept", "application/json")
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
        }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
}
