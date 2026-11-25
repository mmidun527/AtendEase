package com.attendease.terminal

/**
 * Accepts a match only after consecutive consistent frames and a stability
 * window. A previously accepted person must leave the frame for the re-arm
 * duration before that same person can be accepted again.
 */
class StableFaceGate(
    private val requiredFrames: Int,
    private val stabilityMillis: Long,
    private val rearmMillis: Long
) {
    data class Accepted(val employeeId: Long, val similarity: Float)

    private var candidateId: Long? = null
    private var candidateFrames = 0
    private var candidateSince = 0L
    private var blockedEmployeeId: Long? = null
    private var absentSince = 0L

    init {
        require(requiredFrames >= 1 && stabilityMillis >= 0 && rearmMillis >= 0)
    }

    @Synchronized
    fun observe(match: LocalFaceEngine.Match?, now: Long): Accepted? {
        if (match == null || !match.matched) {
            resetCandidate()
            if (absentSince == 0L) absentSince = now
            if (blockedEmployeeId != null && now - absentSince >= rearmMillis) {
                blockedEmployeeId = null
            }
            return null
        }
        absentSince = 0L
        if (blockedEmployeeId == match.employeeId) {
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
        blockedEmployeeId = match.employeeId
        resetCandidate()
        return Accepted(match.employeeId, match.score)
    }

    @Synchronized
    fun reset() {
        resetCandidate()
        blockedEmployeeId = null
        absentSince = 0L
    }

    private fun resetCandidate() {
        candidateId = null
        candidateFrames = 0
        candidateSince = 0L
    }
}
