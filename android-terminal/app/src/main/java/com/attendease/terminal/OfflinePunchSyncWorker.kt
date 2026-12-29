package com.attendease.terminal

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** Retries durable offline punch delivery whenever Android has a network connection. */
class OfflinePunchSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val auth = TerminalAuthStore(applicationContext)
        val token = auth.token() ?: return@withContext Result.retry()
        val store = TerminalOfflineStore(applicationContext)
        try {
            var remaining = store.pendingPunchCount()
            var batches = 0
            while (remaining > 0 && batches < 20) {
                val batch = store.pendingPunchBatch(100)
                if (batch.length() == 0) break
                val response = TerminalApi.syncOfflinePunches(token, batch)
                val results = response.optJSONArray("results")
                    ?: throw IllegalStateException("Sync response did not contain event results.")
                store.applySyncResults(results)
                val nextRemaining = store.pendingPunchCount()
                if (nextRemaining >= remaining) return@withContext Result.retry()
                remaining = nextRemaining
                batches++
            }
            if (store.pendingPunchCount() > 0) return@withContext Result.retry()

            // Refresh the complete server snapshot after queued punches have been
            // delivered. This also picks up admin stale-session corrections when
            // the terminal reconnects, without a request before each face scan.
            val bundle = TerminalApi.offlineBundle(token)
            require(bundle.optInt("company_id") > 0) { "Invalid company data in sync response." }
            store.save(bundle)

            // The worker cannot display UI while running in the background.
            // Defer the update prompt until MainActivity is next foregrounded.
            applicationContext.getSharedPreferences("attendease_update_checks", Context.MODE_PRIVATE)
                .edit().putBoolean("check_after_background_sync", true).apply()
            Result.success()
        } catch (_: Exception) {
            Result.retry()
        }
    }
}
