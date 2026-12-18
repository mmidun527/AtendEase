package com.attendease.terminal

import org.json.JSONObject
import java.text.SimpleDateFormat
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.util.Date
import java.util.Locale
import java.util.UUID

/** Converts stable local face matches into durable offline punch events. */
class OfflineAttendanceMatcher(
    private val store: TerminalOfflineStore,
    bundle: JSONObject,
    private val onStatus: (String, String, Int) -> Unit,
) {
    private val companyId = bundle.getInt("company_id")
    private val employees = JSONObject()
    private val templates: List<Pair<Long, FloatArray>>
    private val threshold: Float
    private val stableFramesRequired: Int
    private val stableMillisRequired: Long
    private val cooldownMillis: Long
    private val rearmMillis: Long
    val manualScanRequired: Boolean
    private var manualScanArmed: Boolean
    private var awaitingFaceRemoval = false
    private var faceAbsentSince = 0L
    private var candidateId = -1L
    private var candidateFrames = 0
    private var candidateSince = 0L
    private var acceptedId = -1L
    private var acceptedAt = 0L

    init {
        val employeeRows = bundle.getJSONArray("employees")
        for (i in 0 until employeeRows.length()) {
            val employee = employeeRows.getJSONObject(i)
            employees.put(employee.getLong("id").toString(), employee)
        }
        val templateRows = bundle.getJSONArray("templates")
        val list = ArrayList<Pair<Long, FloatArray>>(templateRows.length())
        for (i in 0 until templateRows.length()) {
            val item = templateRows.getJSONObject(i)
            val values = item.getJSONArray("embedding")
            list.add(item.getLong("employee_id") to FloatArray(values.length()) { values.getDouble(it).toFloat() })
        }
        templates = list
        threshold = bundle.optDouble("similarity_threshold", 0.45).toFloat()
        val config = bundle.getJSONObject("terminal_config")
        stableFramesRequired = config.optInt("recognition_consistent_frames", 3).coerceIn(2, 20)
        stableMillisRequired = config.optLong("face_stability_seconds", 2).coerceIn(1, 15) * 1000L
        cooldownMillis = config.optLong("punch_cooldown_minutes", 2).coerceIn(0, 120) * 60000L
        rearmMillis = config.optLong("face_rearm_seconds", 3).coerceIn(1, 60) * 1000L
        manualScanRequired = config.optBoolean("manual_scan_button_enabled", true)
        manualScanArmed = !manualScanRequired
    }

    @Synchronized
    fun process(vector: FloatArray, inferenceMs: Long) {
        if (awaitingFaceRemoval) {
            faceAbsentSince = 0L
            resetCandidate()
            onStatus("Please move away from the camera", "The next punch is enabled after your face disappears for " + (rearmMillis / 1000) + " seconds.", store.pendingPunchCount())
            return
        }
        if (manualScanRequired && !manualScanArmed) {
            resetCandidate()
            onStatus("Ready to scan", "Tap Scan before the next employee approaches.", store.pendingPunchCount())
            return
        }
        val match = bestMatch(vector)
        if (match == null || !match.matched) {
            resetCandidate()
            onStatus("Face not recognized", "No matching active employee • " + inferenceMs + " ms", store.pendingPunchCount())
            return
        }
        val now = android.os.SystemClock.elapsedRealtime()
        if (candidateId != match.employeeId) {
            candidateId = match.employeeId
            candidateFrames = 1
            candidateSince = now
        } else candidateFrames++
        val employee = employees.optJSONObject(match.employeeId.toString())
        val name = employee?.optString("full_name").orEmpty()
        val percent = String.format(Locale.US, "%.1f", match.score * 100f)
        val detail = name + " • match " + percent + "% • " + candidateFrames + "/" + stableFramesRequired + " frames"
        if (candidateFrames >= stableFramesRequired && now - candidateSince >= stableMillisRequired) {
            recordPunch(match.employeeId, match.score)
            acceptedId = match.employeeId
            acceptedAt = now
            awaitingFaceRemoval = true
            faceAbsentSince = 0L
            if (manualScanRequired) manualScanArmed = false
            resetCandidate()
        } else onStatus("Hold still for attendance verification", detail, store.pendingPunchCount())
    }

    @Synchronized fun reset() { resetCandidate() }

    @Synchronized
    fun onFacePresentButUnusable() {
        resetCandidate()
        if (awaitingFaceRemoval) faceAbsentSince = 0L
    }

    @Synchronized
    fun onFaceMissing() {
        resetCandidate()
        if (!awaitingFaceRemoval) return
        val now = android.os.SystemClock.elapsedRealtime()
        if (faceAbsentSince == 0L) faceAbsentSince = now
        if (now - faceAbsentSince >= rearmMillis) {
            awaitingFaceRemoval = false
            faceAbsentSince = 0L
            acceptedId = -1L
            acceptedAt = 0L
            onStatus(
                if (manualScanRequired) "Ready for next scan" else "Ready for next employee",
                if (manualScanRequired) "Tap Scan to recognize the next employee." else "Position the next employee in the camera.",
                store.pendingPunchCount(),
            )
        } else {
            val elapsed = now - faceAbsentSince
            val remainingSeconds = ((rearmMillis - elapsed + 999L) / 1000L).coerceAtLeast(1L)
            onStatus(
                "Waiting for face to disappear",
                "Keep the camera area clear for " + remainingSeconds + " more seconds.",
                store.pendingPunchCount(),
            )
        }
    }

    @Synchronized
    fun armManualScan(): Boolean {
        if (!manualScanRequired || awaitingFaceRemoval || manualScanArmed) return false
        manualScanArmed = true
        resetCandidate()
        return true
    }

    private fun bestMatch(probe: FloatArray): Match? {
        if (probe.size != 128) return null
        var bestId = -1L
        var bestScore = -1f
        for ((id, template) in templates) {
            if (template.size != probe.size) continue
            var dot = 0.0
            var a = 0.0
            var b = 0.0
            for (i in probe.indices) {
                dot += probe[i] * template[i]
                a += probe[i] * probe[i]
                b += template[i] * template[i]
            }
            if (a <= 1e-12 || b <= 1e-12) continue
            val score = (dot / kotlin.math.sqrt(a * b)).toFloat()
            if (score > bestScore) { bestScore = score; bestId = id }
        }
        if (bestId <= 0L) return null
        return Match(bestId, bestScore, bestScore >= threshold)
    }

    private fun recordPunch(employeeId: Long, score: Float) {
        try {
            val bundle = store.read() ?: throw IllegalStateException("Employee data is not downloaded.")
            val serverState = bundle.optJSONObject("attendance_state") ?: JSONObject()
            val localState = bundle.optJSONObject("local_attendance_state") ?: JSONObject()
            val state = localState.optJSONObject(employeeId.toString()) ?: serverState.optJSONObject(employeeId.toString())
            val lastType = state?.optString("last_event_type")?.takeIf { it == "IN" || it == "OUT" }
            val eventType = if (lastType == "IN") "OUT" else "IN"
            val now = System.currentTimeMillis()
            val lastAt = state?.optString("last_event_at").orEmpty()
            if (lastAt.isNotBlank() && cooldownMillis > 0) {
                val previous = parseTimestamp(lastAt)
                if (previous > 0L && now - previous < cooldownMillis) {
                    onStatus("Duplicate punch blocked", "Please wait for the configured cooldown.", store.pendingPunchCount())
                    return
                }
            }
            val employee = employees.optJSONObject(employeeId.toString()) ?: JSONObject()
            val capturedAt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX", Locale.US).format(Date(now))
            val event = JSONObject().apply {
                put("event_id", UUID.randomUUID().toString())
                put("company_id", companyId)
                put("employee_id", employeeId)
                put("employee_code", employee.optString("employee_code"))
                put("employee_name", employee.optString("full_name"))
                put("event_type", eventType)
                put("captured_at", capturedAt)
                put("confidence", score.toDouble())
                put("source", "android_offline_face")
                put("sync_status", "pending")
            }
            store.appendPendingPunch(event)
            val message = employee.optString("full_name") + " • " + employee.optString("employee_code") + " • " + capturedAt
            onStatus(eventType + " punch saved offline", message, store.pendingPunchCount())
        } catch (error: Exception) {
            onStatus("Punch could not be saved", error.message ?: "Local storage error", store.pendingPunchCount())
        }
    }

    private fun parseTimestamp(value: String): Long = try {
        OffsetDateTime.parse(value).toInstant().toEpochMilli()
    } catch (_: Exception) {
        try { LocalDateTime.parse(value.replace(" ", "T")).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli() }
        catch (_: Exception) { 0L }
    }

    private fun resetCandidate() {
        candidateId = -1L
        candidateFrames = 0
        candidateSince = 0L
    }

    private data class Match(val employeeId: Long, val score: Float, val matched: Boolean)
}
