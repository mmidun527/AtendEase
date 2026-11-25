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
        val embedding: FloatArray
    )

    data class PendingPunch(
        val eventId: String,
        val companyId: Long,
        val employeeId: Long,
        val eventType: String,
        val deviceCapturedAt: Long,
        val createdAt: Long,
        val syncState: String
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
                .put("embedding", vector))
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
                vector
            )
        }
        return root.getLong("company_id") to list
    }

    @Synchronized
    fun createLocalPunch(companyId: Long, employeeId: Long, capturedAt: Long): PendingPunch {
        require(companyId > 0 && employeeId > 0)
        val queue = readQueue().toMutableList()
        val previous = queue.lastOrNull { it.companyId == companyId && it.employeeId == employeeId }
        val eventType = if (previous == null || previous.eventType == "OUT") "IN" else "OUT"
        val event = PendingPunch(
            UUID.randomUUID().toString(), companyId, employeeId, eventType,
            capturedAt, System.currentTimeMillis(), "pending"
        )
        queue += event
        writeQueue(queue)
        return event
    }

    @Synchronized
    fun pendingPunches(): List<PendingPunch> = readQueue().filter { it.syncState == "pending" }

    @Synchronized
    fun markSynced(eventIds: Set<String>) {
        if (eventIds.isEmpty()) return
        writeQueue(readQueue().map {
            if (eventIds.contains(it.eventId)) it.copy(syncState = "synced") else it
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
                item.getString("sync_state")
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
                .put("sync_state", event.syncState))
        }
        putEncrypted("punch_queue", array.toString())
    }

    private fun putEncrypted(name: String, value: String) {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val encrypted = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val packed = cipher.iv + encrypted
        prefs.edit().putString(name, Base64.encodeToString(packed, Base64.NO_WRAP)).apply()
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
