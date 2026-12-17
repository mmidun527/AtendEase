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
            val batch = store.pendingPunchBatch(100)
            if (batch.length() == 0) return@withContext Result.success()
            val response = TerminalApi.syncOfflinePunches(token, batch)
            val results = response.optJSONArray("results")
                ?: throw IllegalStateException("Sync response did not contain event results.")
            store.applySyncResults(results)
            if (store.pendingPunchCount() > 0) Result.retry() else Result.success()
        } catch (_: Exception) {
            Result.retry()
        }
    }
}
