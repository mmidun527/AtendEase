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
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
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
    private var cameraProvider: ProcessCameraProvider? = null
    private var imageAnalysis: ImageAnalysis? = null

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
            text = "LOCAL FACE ENGINE TEST"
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
            text = "Preparing local face models…"
            textSize = 17f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            setPadding(8, 18, 8, 4)
        }
        detail = TextView(this).apply {
            text = "YuNet detection and SFace embedding will run on this device."
            textSize = 12f
            setTextColor(Color.rgb(148, 163, 184))
            gravity = Gravity.CENTER
            setPadding(8, 4, 8, 12)
        }
        val warning = TextView(this).apply {
            text = "TEST MODE ONLY • No attendance punches are created"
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
        root.addView(warning)
        setContentView(root)

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED) startCamera()
        else permission.launch(Manifest.permission.CAMERA)
    }

    private fun startCamera() {
        status.text = "Loading YuNet and SFace models…"
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            val provider = providerFuture.get()
            cameraProvider = provider
            cameraExecutor.execute {
                try {
                    val engine = LocalFaceEngine(applicationContext)
                    runOnUiThread {
                        if (isFinishing || isDestroyed) return@runOnUiThread
                        bindCamera(provider, engine)
                    }
                } catch (error: Exception) {
                    runOnUiThread {
                        status.text = "Face engine could not start"
                        detail.text = error.message ?: error.javaClass.simpleName
                    }
                }
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun bindCamera(provider: ProcessCameraProvider, engine: LocalFaceEngine) {
        val preview = Preview.Builder().build().also {
            it.surfaceProvider = previewView.surfaceProvider
        }
        val analysis = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setTargetResolution(android.util.Size(640, 480))
            .build()
        analysis.setAnalyzer(cameraExecutor, CameraFrameAnalyzer(engine) { result ->
            runOnUiThread {
                when (result) {
                    is CameraFrameAnalyzer.Result.FaceVectorReady -> {
                        status.text = "Face detected • SFace embedding ready"
                        detail.text = "${result.dimensions}-D feature vector • ${result.inferenceMs} ms"
                    }
                    is CameraFrameAnalyzer.Result.NoFace -> {
                        status.text = "Position your face in the camera"
                        detail.text = "No face detected • ${result.inferenceMs} ms"
                    }
                    is CameraFrameAnalyzer.Result.MultipleFaces -> {
                        status.text = "Only one person should be in frame"
                        detail.text = "Multiple faces detected • ${result.inferenceMs} ms"
                    }
                    is CameraFrameAnalyzer.Result.Failure -> {
                        status.text = "Local inference error"
                        detail.text = result.message
                    }
                }
            }
        })
        try {
            provider.unbindAll()
            provider.bindToLifecycle(
                this,
                CameraSelector.DEFAULT_FRONT_CAMERA,
                preview,
                analysis
            )
            imageAnalysis = analysis
            status.text = "Camera connected • local inference starting"
            detail.text = "Processing camera frames locally; internet is not used for face inference."
        } catch (error: Exception) {
            analysis.clearAnalyzer()
            status.text = "Camera could not start"
            detail.text = error.localizedMessage ?: "Unknown camera error"
        }
    }

    override fun onDestroy() {
        imageAnalysis?.clearAnalyzer()
        cameraProvider?.unbindAll()
        if (::cameraExecutor.isInitialized) cameraExecutor.shutdown()
        super.onDestroy()
    }
}
