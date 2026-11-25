package com.attendease.terminal

/**
 * Requires the same employee to remain the best match over consecutive frames
 * and for the configured stability duration. A miss or identity change resets
 * the candidate. This class never records attendance.
 */
class StableFaceGate(
    private val requiredFrames: Int,
    private val stabilityMillis: Long
) {
    data class Accepted(val employeeId: Long, val similarity: Float)

    private var candidateId: Long? = null
    private var candidateFrames = 0
    private var candidateSince = 0L
    private var lastAcceptedId: Long? = null
    private var lastAcceptedAt = 0L

    init {
        require(requiredFrames >= 1)
        require(stabilityMillis >= 0)
    }

    @Synchronized
    fun observe(match: LocalFaceEngine.Match?, now: Long): Accepted? {
        if (match == null || !match.matched) {
            resetCandidate()
            return null
        }
        if (candidateId != match.employeeId) {
            candidateId = match.employeeId
            candidateFrames = 1
            candidateSince = now
            return null
        }
        candidateFrames += 1
        if (candidateFrames < requiredFrames || now - candidateSince < stabilityMillis) return null

        // Do not repeatedly announce the same continuously-present face.
        if (lastAcceptedId == match.employeeId && now - lastAcceptedAt < stabilityMillis.coerceAtLeast(1)) {
            return null
        }
        lastAcceptedId = match.employeeId
        lastAcceptedAt = now
        resetCandidate()
        return Accepted(match.employeeId, match.score)
    }

    @Synchronized
    fun reset() {
        resetCandidate()
        lastAcceptedId = null
        lastAcceptedAt = 0L
    }

    private fun resetCandidate() {
        candidateId = null
        candidateFrames = 0
        candidateSince = 0L
    }
}
