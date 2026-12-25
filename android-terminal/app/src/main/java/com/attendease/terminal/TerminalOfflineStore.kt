package com.attendease.terminal

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Company directory, attendance state and durable punch outbox encrypted with Android Keystore. */
class TerminalOfflineStore(context: Context) {
    private val file = AtomicFile(File(context.filesDir, "attendease_offline_bundle.enc"))

    @Synchronized
    fun save(bundle: JSONObject) {
        val previous = read()
        val merged = JSONObject(bundle.toString())
        if (previous != null && previous.optInt("company_id") == bundle.optInt("company_id")) {
            // Keep the durable outbox, but let newer server state replace stale local
            // IN/OUT predictions. Preserve local state only when it is newer than the
            // server snapshot (for example, a punch still waiting to sync or review).
            merged.put("pending_punches", previous.optJSONArray("pending_punches") ?: JSONArray())
            val previousLocal = previous.optJSONObject("local_attendance_state") ?: JSONObject()
            val serverState = merged.optJSONObject("attendance_state") ?: JSONObject()
            val reconciledLocal = JSONObject()
            val keys = previousLocal.keys()
            while (keys.hasNext()) {
                val employeeId = keys.next()
                val local = previousLocal.optJSONObject(employeeId) ?: continue
                val localAt = local.optString("last_event_at")
                val serverAt = serverState.optJSONObject(employeeId)?.optString("last_event_at").orEmpty()
                val localMillis = parseStateTimestamp(localAt)
                val serverMillis = parseStateTimestamp(serverAt)
                if (localMillis == 0L || (serverMillis == 0L && localAt.isNotBlank()) ||
                    (localMillis > serverMillis && localAt.isNotBlank())) {
                    reconciledLocal.put(employeeId, JSONObject(local.toString()))
                }
            }
            merged.put("local_attendance_state", reconciledLocal)
            previous.optJSONObject("latest_punch")?.let { merged.put("latest_punch", JSONObject(it.toString())) }
        } else {
            merged.put("pending_punches", JSONArray())
            merged.put("local_attendance_state", JSONObject())
        }
        writeEncrypted(merged)
    }

    @Synchronized
    fun read(): JSONObject? {
        if (!file.baseFile.exists()) return null
        val bytes = file.openRead().use { it.readBytes() }
        require(bytes.size > 13) { "Stored employee data is incomplete." }
        val ivLength = bytes[0].toInt() and 0xff
        require(ivLength in 12..16 && bytes.size > 1 + ivLength) { "Stored employee data is invalid." }
        val iv = bytes.copyOfRange(1, 1 + ivLength)
        val encrypted = bytes.copyOfRange(1 + ivLength, bytes.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
        return JSONObject(String(cipher.doFinal(encrypted), Charsets.UTF_8))
    }

    @Synchronized
    fun appendPendingPunch(punch: JSONObject) {
        val bundle = read() ?: throw IllegalStateException("Download employee data before recording attendance.")
        val queue = bundle.optJSONArray("pending_punches") ?: JSONArray()
        val eventId = punch.optString("event_id")
        require(eventId.isNotBlank() && (0 until queue.length()).none {
            queue.getJSONObject(it).optString("event_id") == eventId
        }) { "Duplicate local punch event." }
        queue.put(punch)
        bundle.put("pending_punches", queue)
        bundle.put("latest_punch", JSONObject(punch.toString()))
        val localState = bundle.optJSONObject("local_attendance_state") ?: JSONObject()
        localState.put(punch.getString("employee_id"), JSONObject().apply {
            put("last_event_type", punch.getString("event_type"))
            put("last_event_at", punch.getString("captured_at"))
        })
        bundle.put("local_attendance_state", localState)
        writeEncrypted(bundle)
    }

    @Synchronized
    fun pendingPunchBatch(limit: Int = 100): JSONArray {
        val queue = read()?.optJSONArray("pending_punches") ?: return JSONArray()
        val batch = JSONArray()
        for (i in 0 until minOf(queue.length(), limit)) batch.put(JSONObject(queue.getJSONObject(i).toString()))
        return batch
    }

    @Synchronized
    fun applySyncResults(results: JSONArray) {
        val bundle = read() ?: return
        val queue = bundle.optJSONArray("pending_punches") ?: JSONArray()
        val reviewLog = bundle.optJSONArray("sync_review_events") ?: JSONArray()
        val completedIds = mutableSetOf<String>()
        for (i in 0 until results.length()) {
            val result = results.getJSONObject(i)
            val status = result.optString("status")
            val eventId = result.optString("event_id")
            if (eventId.isBlank()) continue
            if (status == "accepted") {
                completedIds.add(eventId)
            } else if (status == "pending_review") {
                completedIds.add(eventId)
                reviewLog.put(result)
            }
        }
        val remaining = JSONArray()
        for (i in 0 until queue.length()) {
            val event = queue.getJSONObject(i)
            if (!completedIds.contains(event.optString("event_id"))) remaining.put(event)
        }
        bundle.put("pending_punches", remaining)
        bundle.put("sync_review_events", reviewLog)
        writeEncrypted(bundle)
    }

    @Synchronized
    fun updateTerminalConfig(config: JSONObject) {
        val bundle = read() ?: throw IllegalStateException("Download employee data before refreshing settings.")
        bundle.put("terminal_config", JSONObject(config.toString()))
        writeEncrypted(bundle)
    }

    @Synchronized fun pendingPunchCount(): Int = read()?.optJSONArray("pending_punches")?.length() ?: 0
    @Synchronized fun clear() { file.delete() }

    private fun parseStateTimestamp(value: String): Long = try {
        java.time.OffsetDateTime.parse(value).toInstant().toEpochMilli()
    } catch (_: Exception) {
        try {
            java.time.LocalDateTime.parse(value.replace(" ", "T"))
                .atZone(java.time.ZoneId.systemDefault()).toInstant().toEpochMilli()
        } catch (_: Exception) { 0L }
    }

    private fun writeEncrypted(bundle: JSONObject) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val encrypted = cipher.doFinal(bundle.toString().toByteArray(Charsets.UTF_8))
        val iv = cipher.iv
        val output = ByteArray(1 + iv.size + encrypted.size)
        output[0] = iv.size.toByte()
        System.arraycopy(iv, 0, output, 1, iv.size)
        System.arraycopy(encrypted, 0, output, 1 + iv.size, encrypted.size)
        val stream = file.startWrite()
        try { stream.write(output); file.finishWrite(stream) }
        catch (error: Exception) { file.failWrite(stream); throw error }
    }

    private fun getOrCreateKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEY_STORE).apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEY_STORE)
        generator.init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).setRandomizedEncryptionRequired(true).build())
        return generator.generateKey()
    }

    private companion object {
        const val ANDROID_KEY_STORE = "AndroidKeyStore"
        const val KEY_ALIAS = "attendease_offline_bundle_key_v1"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
