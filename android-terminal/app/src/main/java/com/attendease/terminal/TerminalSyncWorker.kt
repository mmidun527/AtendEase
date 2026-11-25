package com.attendease.terminal

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class TerminalSyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        try {
            val config = TerminalConfig(applicationContext)
            val token = config.token ?: return@withContext Result.failure()
            val store = EncryptedTerminalStore(applicationContext)
            val batch = store.pendingPunches().filter { it.companyId == config.companyId }.take(100)
            if (batch.isEmpty()) return@withContext Result.success()
            val (completed, rejected) = TerminalApi(config.baseUrl).syncOfflinePunches(token, batch)
            store.markSynced(completed)
            store.markRejected(rejected)
            if (completed.size + rejected.size == batch.size) Result.success() else Result.retry()
        } catch (_: Exception) {
            Result.retry()
        }
    }
}
