package com.attendease.terminal

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class TerminalApi(private val baseUrl: String) {
    data class Login(val token: String, val companyId: Long, val companyName: String, val role: String)
    data class Bundle(val companyId: Long, val companyName: String, val modelVersion: String,
                      val threshold: Float, val employees: List<EncryptedTerminalStore.EmployeeTemplate>)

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
            else EncryptedTerminalStore.EmployeeTemplate(id, value.first, value.second, value.third)
        }
        return Bundle(obj.getLong("company_id"), obj.getString("company_name"),
            obj.getString("model_version"), obj.getDouble("similarity_threshold").toFloat(), templates)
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
