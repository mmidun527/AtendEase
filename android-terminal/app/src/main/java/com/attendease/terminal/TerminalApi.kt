package com.attendease.terminal

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class TerminalApi(private val baseUrl: String) {
    data class Login(val token: String, val companyId: Long, val companyName: String, val role: String)
    data class Bundle(val companyId: Long, val companyName: String, val modelVersion: String,
                      val threshold: Float, val stabilitySeconds: Int, val consistentFrames: Int,
                      val rearmSeconds: Int, val cooldownMinutes: Int,
                      val employees: List<EncryptedTerminalStore.EmployeeTemplate>)

    fun login(username: String, password: String): Login {
        val json = JSONObject().put("username", username).put("password", password)
        val response = request("POST", "/api/auth/login", null, json.toString())
        val obj = JSONObject(response)
        return Login(obj.getString("access_token"), obj.getLong("company_id"),
            obj.getString("company_name"), obj.getString("role"))
    }

    fun downloadBundle(token: String): Bundle {
        val obj = JSONObject(request("GET", "/api/terminal/offline-bundle", token, null))
        val employees = mutableMapOf<Long, Triple<String, String, FloatArray>>()
        val employeeArray = obj.getJSONArray("employees")
        for (i in 0 until employeeArray.length()) {
            val item = employeeArray.getJSONObject(i)
            employees[item.getLong("id")] = Triple(item.getString("employee_code"), item.getString("full_name"), floatArrayOf())
        }
        val templateArray = obj.getJSONArray("templates")
        for (i in 0 until templateArray.length()) {
            val item = templateArray.getJSONObject(i)
            val id = item.getLong("employee_id")
            val existing = employees[id] ?: continue
            val vectorJson = item.getJSONArray("embedding")
            val vector = FloatArray(vectorJson.length()) { vectorJson.getDouble(it).toFloat() }
            employees[id] = Triple(existing.first, existing.second, vector)
        }
        val templates = employees.mapNotNull { (id, value) ->
            if (value.third.isEmpty()) null
            else {
                val employeeJson = (0 until employeeArray.length()).map { employeeArray.getJSONObject(it) }
                    .first { it.getLong("id") == id }
                EncryptedTerminalStore.EmployeeTemplate(
                    id, value.first, value.second, value.third,
                    employeeJson.optString("next_punch", "IN"),
                    employeeJson.optString("session_status", "none"),
                    employeeJson.optString("last_punch_at").takeIf { it.isNotBlank() }
                )
            }
        }
        val cfg = obj.getJSONObject("terminal_config")
        return Bundle(obj.getLong("company_id"), obj.getString("company_name"),
            obj.getString("model_version"), obj.getDouble("similarity_threshold").toFloat(),
            cfg.optInt("face_stability_seconds", 2), cfg.optInt("recognition_consistent_frames", 3),
            cfg.optInt("face_rearm_seconds", 3), cfg.optInt("punch_cooldown_minutes", 2), templates)
    }

    fun syncOfflinePunches(token: String, punches: List<EncryptedTerminalStore.PendingPunch>): Pair<Set<String>, Set<String>> {
        if (punches.isEmpty()) return emptySet<String>() to emptySet()
        val events = org.json.JSONArray()
        punches.forEach { punch ->
            events.put(JSONObject()
                .put("event_id", punch.eventId)
                .put("employee_id", punch.employeeId)
                .put("event_type", punch.eventType)
                .put("confidence", punch.confidence.toDouble())
                .put("captured_at", java.time.Instant.ofEpochMilli(punch.deviceCapturedAt).toString()))
        }
        val response = JSONObject(request("POST", "/api/terminal/offline-punches/sync", token,
            JSONObject().put("events", events).toString()))
        val completed = mutableSetOf<String>()
        val rejected = mutableSetOf<String>()
        val results = response.getJSONArray("results")
        for (i in 0 until results.length()) {
            val result = results.getJSONObject(i)
            when (result.optString("status")) {
                "recorded", "review_required" -> completed += result.getString("event_id")
                "rejected" -> rejected += result.getString("event_id")
            }
        }
        return completed to rejected
    }

    private fun request(method: String, path: String, token: String?, body: String?): String {
        val url = URL(baseUrl.trimEnd('/') + path)
        val connection = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 15000
            readTimeout = 30000
            setRequestProperty("Accept", "application/json")
            if (token != null) setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                doOutput = true
                setRequestProperty("Content-Type", "application/json")
            }
        }
        try {
            if (body != null) connection.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
            if (code !in 200..299) {
                val message = try { JSONObject(text).optString("detail", "Request failed ($code)") }
                               catch (_: Exception) { "Request failed ($code)" }
                throw IllegalStateException(message)
            }
            return text
        } finally { connection.disconnect() }
    }
}
