package com.attendease.terminal

import android.content.Context
import org.opencv.android.OpenCVLoader
import org.opencv.core.Mat
import org.opencv.core.Size
import org.opencv.objdetect.FaceDetectorYN
import org.opencv.objdetect.FaceRecognizerSF
import java.io.File

/** Local YuNet/SFace inference. Recognition parity with the Python backend is still a release gate. */
class LocalFaceEngine(context: Context) {
    companion object {
        const val MODEL_VERSION = "yunet-2023mar+sface-2021dec"
        const val SIMILARITY_THRESHOLD = 0.45f
        const val EMBEDDING_SIZE = 128
        private const val DETECTOR_FILE = "face_detection_yunet_2023mar.onnx"
        private const val RECOGNIZER_FILE = "face_recognition_sface_2021dec.onnx"
    }

    private val detector: FaceDetectorYN
    private val recognizer: FaceRecognizerSF

    init {
        check(OpenCVLoader.initLocal()) { "OpenCV native runtime could not be loaded" }
        detector = FaceDetectorYN.create(
            copyAsset(context, DETECTOR_FILE), "", Size(320.0, 320.0), 0.8f, 0.3f, 5000
        )
        recognizer = FaceRecognizerSF.create(copyAsset(context, RECOGNIZER_FILE), "")
    }

    /** Expects an upright, 8-bit, three-channel BGR frame, matching Python cv2.imread(). */
    @Synchronized
    fun embedding(frameBgr: Mat): FloatArray {
        require(!frameBgr.empty()) { "Camera frame is empty" }
        require(frameBgr.channels() == 3) { "Expected a three-channel BGR camera frame" }
        detector.setInputSize(Size(frameBgr.cols().toDouble(), frameBgr.rows().toDouble()))

        val faces = Mat()
        val aligned = Mat()
        val feature = Mat()
        try {
            detector.detect(frameBgr, faces)
            require(faces.rows() == 1) {
                if (faces.rows() == 0) "No face detected" else "Multiple faces detected"
            }

            recognizer.alignCrop(frameBgr, faces.row(0), aligned)
            recognizer.feature(aligned, feature)
            val count = feature.total().toInt() * feature.channels()
            require(count == EMBEDDING_SIZE) {
                "Unexpected SFace embedding size: $count (expected $EMBEDDING_SIZE)"
            }

            val values = FloatArray(count)
            feature.get(0, 0, values)
            val norm = kotlin.math.sqrt(values.sumOf { it.toDouble() * it.toDouble() }).toFloat()
            require(norm > 1e-12f && norm.isFinite()) { "Invalid face feature vector" }
            return FloatArray(values.size) { values[it] / norm }
        } finally {
            faces.release()
            aligned.release()
            feature.release()
        }
    }

    fun bestMatch(probe: FloatArray, templates: List<Pair<Long, FloatArray>>, threshold: Float = SIMILARITY_THRESHOLD): Match? {
        if (probe.size != EMBEDDING_SIZE) return null
        var best: Match? = null
        for ((employeeId, template) in templates) {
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
            if (best == null || score > best.score) best = Match(employeeId, score)
        }
        return best?.copy(matched = best.score >= threshold)
    }

    private fun copyAsset(context: Context, name: String): String {
        val target = File(context.filesDir, name)
        if (!target.exists() || target.length() == 0L) {
            context.assets.open(name).use { input ->
                target.outputStream().use { output -> input.copyTo(output) }
            }
        }
        check(target.exists() && target.length() > 0L) { "Model asset missing: $name" }
        return target.absolutePath
    }

    data class Match(val employeeId: Long, val score: Float, val matched: Boolean = false)
}
