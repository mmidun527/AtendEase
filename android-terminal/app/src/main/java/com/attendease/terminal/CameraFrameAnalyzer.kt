package com.attendease.terminal

import android.graphics.Bitmap
import android.os.SystemClock
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import org.opencv.android.Utils
import org.opencv.core.Core
import org.opencv.core.Mat
import org.opencv.imgproc.Imgproc

/** Runs local YuNet/SFace inference on CameraX frames. No attendance is created in this phase. */
class CameraFrameAnalyzer(
    private val faceEngine: LocalFaceEngine,
    private val onResult: (Result) -> Unit,
) : ImageAnalysis.Analyzer {
    private var lastInferenceAt = 0L

    override fun analyze(image: ImageProxy) {
        val now = SystemClock.elapsedRealtime()
        if (now - lastInferenceAt < INFERENCE_INTERVAL_MS) {
            image.close()
            return
        }
        lastInferenceAt = now

        var bitmap: Bitmap? = null
        val rgba = Mat()
        val upright = Mat()
        val bgr = Mat()
        val startedAt = SystemClock.elapsedRealtime()
        try {
            bitmap = image.toBitmap()
            Utils.bitmapToMat(bitmap, rgba)
            when (image.imageInfo.rotationDegrees) {
                90 -> Core.rotate(rgba, upright, Core.ROTATE_90_CLOCKWISE)
                180 -> Core.rotate(rgba, upright, Core.ROTATE_180)
                270 -> Core.rotate(rgba, upright, Core.ROTATE_90_COUNTERCLOCKWISE)
                else -> rgba.copyTo(upright)
            }
            Imgproc.cvtColor(upright, bgr, Imgproc.COLOR_RGBA2BGR)
            val vector = faceEngine.embedding(bgr)
            val elapsed = SystemClock.elapsedRealtime() - startedAt
            onResult(Result.FaceVectorReady(vector.size, elapsed))
        } catch (error: IllegalArgumentException) {
            val message = error.message ?: "Face processing failed"
            val elapsed = SystemClock.elapsedRealtime() - startedAt
            when {
                message.contains("No face detected", ignoreCase = true) ->
                    onResult(Result.NoFace(elapsed))
                message.contains("Multiple faces", ignoreCase = true) ->
                    onResult(Result.MultipleFaces(elapsed))
                else -> onResult(Result.Failure(message))
            }
        } catch (error: Exception) {
            onResult(Result.Failure(error.message ?: error.javaClass.simpleName))
        } finally {
            bitmap?.recycle()
            rgba.release()
            upright.release()
            bgr.release()
            image.close()
        }
    }

    sealed class Result {
        data class FaceVectorReady(val dimensions: Int, val inferenceMs: Long) : Result()
        data class NoFace(val inferenceMs: Long) : Result()
        data class MultipleFaces(val inferenceMs: Long) : Result()
        data class Failure(val message: String) : Result()
    }

    private companion object {
        const val INFERENCE_INTERVAL_MS = 500L
    }
}
