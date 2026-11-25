package com.attendease.terminal

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.widget.TextView
import android.widget.LinearLayout
import android.widget.FrameLayout
import android.view.Gravity
import android.graphics.Color
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.Preview
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import org.opencv.core.Core
import org.opencv.core.CvType
import org.opencv.core.Mat
import org.opencv.imgproc.Imgproc
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicBoolean
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {
    private lateinit var cameraExecutor: ExecutorService
    private lateinit var previewView: PreviewView
    private lateinit var status: TextView
    private lateinit var detail: TextView
    private var faceEngine: LocalFaceEngine? = null
    private val processing = AtomicBoolean(false)
    private var lastMessageAt = 0L

    private val permission = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) startCamera() else status.text = "Camera permission is required"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cameraExecutor = Executors.newSingleThreadExecutor()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.rgb(15, 23, 42))
            setPadding(24, 32, 24, 24)
        }
        val heading = TextView(this).apply {
            text = "AtendEase"
            textSize = 28f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
        }
        val subtitle = TextView(this).apply {
            text = "ON-DEVICE FACE TERMINAL"
            textSize = 12f
            setTextColor(Color.rgb(148, 163, 184))
            gravity = Gravity.CENTER
            setPadding(0, 6, 0, 20)
        }
        previewView = PreviewView(this).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        }
        val cameraFrame = FrameLayout(this).apply {
            addView(previewView, FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            ))
        }
        status = TextView(this).apply {
            text = "Starting camera…"
            textSize = 16f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            setPadding(8, 20, 8, 12)
        }
        detail = TextView(this).apply {
            text = "Loading local face models…"
            textSize = 12f
            setTextColor(Color.rgb(148, 163, 184))
            gravity = Gravity.CENTER
            setPadding(8, 4, 8, 12)
        }
        val foot = TextView(this).apply {
            text = "Attendance recording remains disabled until a verified company directory is provisioned."
            textSize = 12f
            setTextColor(Color.rgb(251, 191, 36))
            gravity = Gravity.CENTER
            setPadding(8, 12, 8, 8)
        }
        root.addView(heading)
        root.addView(subtitle)
        root.addView(cameraFrame, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f
        ))
        root.addView(status)
        root.addView(detail)
        root.addView(foot)
        setContentView(root)

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED) startCamera()
        else permission.launch(Manifest.permission.CAMERA)
    }

    private fun startCamera() {
        status.text = "Loading local YuNet/SFace models…"
        cameraExecutor.execute {
            try {
                faceEngine = LocalFaceEngine(applicationContext)
                runOnUiThread { detail.text = "Models loaded • recognition runs on this device" }
            } catch (error: Exception) {
                runOnUiThread {
                    status.text = "Face models unavailable"
                    detail.text = error.localizedMessage ?: "Could not initialize OpenCV"
                }
            }
        }
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            val provider = providerFuture.get()
            val preview = Preview.Builder().build().also {
                it.surfaceProvider = previewView.surfaceProvider
            }
            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()
            analysis.setAnalyzer(cameraExecutor) { image -> analyzeFrame(image) }
            try {
                provider.unbindAll()
                provider.bindToLifecycle(
                    this, CameraSelector.DEFAULT_FRONT_CAMERA, preview, analysis
                )
                status.text = "Camera connected • initializing recognition"
            } catch (error: Exception) {
                status.text = "Camera could not start: ${error.localizedMessage}"
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun analyzeFrame(proxy: ImageProxy) {
        if (!processing.compareAndSet(false, true)) { proxy.close(); return }
        try {
            val engine = faceEngine ?: return
            val bgr = imageProxyToBgr(proxy)
            try {
                val vector = engine.embedding(bgr)
                val now = System.currentTimeMillis()
                if (now - lastMessageAt > 1200) {
                    lastMessageAt = now
                    runOnUiThread {
                        status.text = "Face detected • local feature extracted"
                        detail.text = "SFace vector ready (${vector.size} values) • waiting for company employee data"
                    }
                }
            } catch (error: IllegalArgumentException) {
                val now = System.currentTimeMillis()
                if (now - lastMessageAt > 1200) {
                    lastMessageAt = now
                    runOnUiThread {
                        status.text = error.message ?: "Position your face in the camera"
                        detail.text = "Recognition is processed locally on this phone"
                    }
                }
            } catch (error: Exception) {
                val now = System.currentTimeMillis()
                if (now - lastMessageAt > 2500) {
                    lastMessageAt = now
                    runOnUiThread { detail.text = "Recognition error: ${error.localizedMessage}" }
                }
            } finally { bgr.release() }
        } finally {
            proxy.close()
            processing.set(false)
        }
    }

    private fun imageProxyToBgr(image: ImageProxy): Mat {
        require(image.format == android.graphics.ImageFormat.YUV_420_888) { "Unsupported camera image format" }
        val width = image.width
        val height = image.height
        val y = image.planes[0]
        val u = image.planes[1]
        val v = image.planes[2]
        val nv21 = ByteArray(width * height * 3 / 2)
        copyPlane(y.buffer, y.rowStride, y.pixelStride, width, height, nv21, 0)
        var offset = width * height
        for (row in 0 until height / 2) {
            for (col in 0 until width / 2) {
                nv21[offset++] = v.buffer.get(row * v.rowStride + col * v.pixelStride)
                nv21[offset++] = u.buffer.get(row * u.rowStride + col * u.pixelStride)
            }
        }
        val yuv = Mat(height + height / 2, width, CvType.CV_8UC1)
        yuv.put(0, 0, nv21)
        val bgr = Mat()
        Imgproc.cvtColor(yuv, bgr, Imgproc.COLOR_YUV2BGR_NV21)
        yuv.release()
        val rotation = image.imageInfo.rotationDegrees
        if (rotation == 0) return bgr
        val rotated = Mat()
        when (rotation) {
            90 -> Core.rotate(bgr, rotated, Core.ROTATE_90_CLOCKWISE)
            180 -> Core.rotate(bgr, rotated, Core.ROTATE_180)
            270 -> Core.rotate(bgr, rotated, Core.ROTATE_90_COUNTERCLOCKWISE)
            else -> bgr.copyTo(rotated)
        }
        bgr.release()
        return rotated
    }

    private fun copyPlane(buffer: ByteBuffer, rowStride: Int, pixelStride: Int,
        width: Int, height: Int, output: ByteArray, outputOffset: Int) {
        var out = outputOffset
        for (row in 0 until height) for (col in 0 until width) {
            output[out++] = buffer.get(row * rowStride + col * pixelStride)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        if (::cameraExecutor.isInitialized) cameraExecutor.shutdown()
    }
}
