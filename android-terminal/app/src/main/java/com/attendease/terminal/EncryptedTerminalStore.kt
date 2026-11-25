package com.attendease.terminal

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.security.KeyStore
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Small encrypted local cache for a terminal directory and queued punch events.
 * The cloud sync protocol and authenticated provisioning must be added before production.
 */
class EncryptedTerminalStore(context: Context) {
    private val prefs = context.getSharedPreferences("terminal_secure_cache", Context.MODE_PRIVATE)
    private val keyAlias = "attendease_terminal_cache_v1"

    data class EmployeeTemplate(
        val employeeId: Long,
        val employeeCode: String,
        val fullName: String,
        val embedding: FloatArray,
        val nextPunch: String = "IN",
        val sessionStatus: String = "none",
        val lastPunchAt: String? = null
    )

    data class PendingPunch(
        val eventId: String,
        val companyId: Long,
        val employeeId: Long,
        val eventType: String,
        val deviceCapturedAt: Long,
        val createdAt: Long,
        val syncState: String,
        val confidence: Float = 0f
    )

    @Synchronized
    fun saveDirectory(companyId: Long, employees: List<EmployeeTemplate>, modelVersion: String) {
        require(companyId > 0)
        val root = JSONObject()
            .put("company_id", companyId)
            .put("model_version", modelVersion)
            .put("saved_at", System.currentTimeMillis())
        val array = JSONArray()
        employees.forEach { employee ->
            require(employee.employeeId > 0 && employee.embedding.isNotEmpty())
            val vector = JSONArray()
            employee.embedding.forEach { vector.put(it.toDouble()) }
            array.put(JSONObject()
                .put("employee_id", employee.employeeId)
                .put("employee_code", employee.employeeCode)
                .put("full_name", employee.fullName)
                .put("embedding", vector)
                .put("next_punch", employee.nextPunch)
                .put("session_status", employee.sessionStatus)
                .put("last_punch_at", employee.lastPunchAt))
        }
        root.put("employees", array)
        putEncrypted("directory", root.toString())
    }

    @Synchronized
    fun readDirectory(): Pair<Long, List<EmployeeTemplate>>? {
        val raw = getEncrypted("directory") ?: return null
        val root = JSONObject(raw)
        val list = mutableListOf<EmployeeTemplate>()
        val array = root.getJSONArray("employees")
        for (i in 0 until array.length()) {
            val item = array.getJSONObject(i)
            val vectorJson = item.getJSONArray("embedding")
            val vector = FloatArray(vectorJson.length()) { vectorJson.getDouble(it).toFloat() }
            list += EmployeeTemplate(
                item.getLong("employee_id"),
                item.getString("employee_code"),
                item.getString("full_name"),
                vector,
                item.optString("next_punch", "IN"),
                item.optString("session_status", "none"),
                item.optString("last_punch_at").takeIf { it.isNotBlank() }
            )
        }
        return root.getLong("company_id") to list
    }

    @Synchronized
    fun nextPunchType(companyId: Long, employeeId: Long): String {
        val queued = readQueue().filter { it.companyId == companyId && it.employeeId == employeeId }
            .maxByOrNull { it.deviceCapturedAt }
        if (queued != null) {
            check(queued.syncState != "rejected") { "This employee's last offline punch needs administrator review. Do not record another punch yet." }
            return if (queued.eventType == "IN") "OUT" else "IN"
        }
        val directory = readDirectory()?.takeIf { it.first == companyId }?.second
            ?: throw IllegalStateException("Company employee directory is not provisioned.")
        val employee = directory.firstOrNull { it.employeeId == employeeId }
            ?: throw IllegalStateException("Employee is not in the provisioned directory.")
        check(employee.nextPunch != "REVIEW") { "Attendance requires administrator review." }
        return employee.nextPunch
    }

    @Synchronized
    fun validateCooldown(companyId: Long, employeeId: Long, now: Long, cooldownMinutes: Int) {
        val queued = readQueue().filter { it.companyId == companyId && it.employeeId == employeeId }
            .maxByOrNull { it.deviceCapturedAt }
        val lastTime = queued?.deviceCapturedAt ?: run {
            val employee = readDirectory()?.takeIf { it.first == companyId }?.second
                ?.firstOrNull { it.employeeId == employeeId }
                ?: throw IllegalStateException("Employee is not in the provisioned directory.")
            employee.lastPunchAt?.let {
                try { java.time.Instant.parse(it).toEpochMilli() } catch (_: Exception) { 0L }
            } ?: 0L
        }
        if (lastTime > 0L) {
            val required = maxOf(2, cooldownMinutes.coerceAtLeast(0) * 60) * 1000L
            val remaining = required - (now - lastTime)
            check(remaining <= 0L) {
                "Please wait ${(remaining / 1000L).coerceAtLeast(1L)} seconds before the next punch."
            }
        }
    }

    @Synchronized
    fun enqueuePunch(companyId: Long, employeeId: Long, eventType: String, confidence: Float, capturedAt: Long): PendingPunch {
        require(companyId > 0 && employeeId > 0 && eventType in listOf("IN", "OUT"))
        require(confidence in 0f..1f)
        val event = PendingPunch(
            UUID.randomUUID().toString(), companyId, employeeId, eventType,
            capturedAt, System.currentTimeMillis(), "pending"
        )
        val queue = readQueue().toMutableList()
        queue += event
        val saved = prefs.edit().putString("punch_queue", encryptToString(JSONArray().apply {
            queue.forEach { item ->
                put(JSONObject().put("event_id", item.eventId).put("company_id", item.companyId)
                    .put("employee_id", item.employeeId).put("event_type", item.eventType)
                    .put("device_captured_at", item.deviceCapturedAt).put("created_at", item.createdAt)
                    .put("sync_state", item.syncState).put("confidence", if (item.eventId == event.eventId) confidence.toDouble() else item.confidence.toDouble()))
            }
        }.toString())).commit()
        check(saved) { "Could not persist attendance event to encrypted local storage." }
        return event
    }

    @Synchronized
    fun pendingPunches(): List<PendingPunch> = readQueue().filter { it.syncState == "pending" }
        .sortedBy { it.deviceCapturedAt }

    @Synchronized
    fun markSynced(eventIds: Set<String>) {
        if (eventIds.isEmpty()) return
        writeQueue(readQueue().map {
            if (eventIds.contains(it.eventId)) it.copy(syncState = "synced") else it
        })
    }

    @Synchronized
    fun markRejected(eventIds: Set<String>) {
        if (eventIds.isEmpty()) return
        writeQueue(readQueue().map {
            if (eventIds.contains(it.eventId)) it.copy(syncState = "rejected") else it
        })
    }

    private fun readQueue(): List<PendingPunch> {
        val raw = getEncrypted("punch_queue") ?: return emptyList()
        val array = JSONArray(raw)
        return (0 until array.length()).map { index ->
            val item = array.getJSONObject(index)
            PendingPunch(
                item.getString("event_id"), item.getLong("company_id"),
                item.getLong("employee_id"), item.getString("event_type"),
                item.getLong("device_captured_at"), item.getLong("created_at"),
                item.getString("sync_state"),
                item.optDouble("confidence", 0.0).toFloat()
            )
        }
    }

    private fun writeQueue(events: List<PendingPunch>) {
        val array = JSONArray()
        events.forEach { event ->
            array.put(JSONObject()
                .put("event_id", event.eventId)
                .put("company_id", event.companyId)
                .put("employee_id", event.employeeId)
                .put("event_type", event.eventType)
                .put("device_captured_at", event.deviceCapturedAt)
                .put("created_at", event.createdAt)
                .put("sync_state", event.syncState)
                .put("confidence", event.confidence.toDouble()))
        }
        putEncrypted("punch_queue", array.toString())
    }

    private fun putEncrypted(name: String, value: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val packed = cipher.iv + encrypted
        val ok = prefs.edit().putString(name, Base64.encodeToString(packed, Base64.NO_WRAP)).commit()
        check(ok) { "Could not persist encrypted terminal data." }
    }

    private fun encryptToString(value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        return Base64.encodeToString(cipher.iv + cipher.doFinal(value.toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
    }

    private fun getEncrypted(name: String): String? {
        val encoded = prefs.getString(name, null) ?: return null
        val packed = Base64.decode(encoded, Base64.NO_WRAP)
        require(packed.size > 12) { "Encrypted terminal cache is corrupted" }
        val iv = packed.copyOfRange(0, 12)
        val encrypted = packed.copyOfRange(12, packed.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(encrypted), Charsets.UTF_8)
    }

    private fun secretKey(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(keyAlias, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build())
        return generator.generateKey()
    }
}
