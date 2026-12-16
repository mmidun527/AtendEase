package com.attendease.terminal

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.graphics.Color
import android.widget.*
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
    private lateinit var root: LinearLayout
    private lateinit var previewView: PreviewView
    private lateinit var status: TextView
    private lateinit var detail: TextView
    private lateinit var authStore: TerminalAuthStore
    private var cameraProvider: ProcessCameraProvider? = null
    private var imageAnalysis: ImageAnalysis? = null

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startCamera() else status.text = "Camera permission is required"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cameraExecutor = Executors.newSingleThreadExecutor()
        authStore = TerminalAuthStore(applicationContext)
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.rgb(15, 23, 42))
            setPadding(24, 32, 24, 24)
        }
        setContentView(root)
        val token = authStore.token()
        if (token.isNullOrBlank()) showLogin() else validateSavedSession(token)
    }

    private fun showLogin(message: String? = null) {
        root.removeAllViews()
        val heading = TextView(this).apply {
            text = "AtendEase"; textSize = 30f; setTextColor(Color.WHITE); gravity = Gravity.CENTER
        }
        val subtitle = TextView(this).apply {
            text = "ANDROID ATTENDANCE TERMINAL"; textSize = 12f
            setTextColor(Color.rgb(148, 163, 184)); gravity = Gravity.CENTER
            setPadding(0, 8, 0, 28)
        }
        val username = EditText(this).apply {
            hint = "Terminal username"; setSingleLine(); setTextColor(Color.WHITE)
            setHintTextColor(Color.LTGRAY)
        }
        val password = EditText(this).apply {
            hint = "Password"
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
            setSingleLine(); setTextColor(Color.WHITE); setHintTextColor(Color.LTGRAY)
        }
        status = TextView(this).apply {
            text = message ?: "Sign in using the Terminal account created by your company Admin."
            textSize = 13f; setTextColor(Color.rgb(203, 213, 225)); gravity = Gravity.CENTER
            setPadding(0, 18, 0, 16)
        }
        val login = Button(this).apply {
            text = "Sign in"
            setOnClickListener {
                val user = username.text.toString().trim()
                val pass = password.text.toString()
                if (user.isBlank() || pass.isBlank()) {
                    status.text = "Enter your Terminal username and password."; return@setOnClickListener
                }
                isEnabled = false
                status.text = "Signing in securely…"
                cameraExecutor.execute {
                    try {
                        val response = TerminalApi.login(user, pass, authStore.deviceId(), authStore.deviceName())
                        authStore.save(response.getString("access_token"))
                        runOnUiThread { showTerminal(response.optString("company_name")) }
                    } catch (error: Exception) {
                        runOnUiThread { status.text = error.message ?: "Sign-in failed."; isEnabled = true }
                    }
                }
            }
        }
        root.addView(heading, matchWrap()); root.addView(subtitle, matchWrap())
        root.addView(username, matchWrap()); root.addView(password, matchWrap())
        root.addView(login, matchWrap()); root.addView(status, matchWrap())
    }

    private fun validateSavedSession(token: String) {
        status = TextView(this).apply { text = "Checking saved terminal session…"; setTextColor(Color.WHITE) }
        root.addView(status, matchWrap())
        cameraExecutor.execute {
            try {
                val profile = TerminalApi.me(token)
                runOnUiThread { showTerminal(profile.optString("company_name")) }
            } catch (_: Exception) {
                authStore.clearToken()
                runOnUiThread { showLogin("Your terminal session has expired or was revoked. Please sign in again.") }
            }
        }
    }

    private fun showTerminal(companyName: String?) {
        root.removeAllViews()
        val heading = TextView(this).apply {
            text = "AtendEase"; textSize = 28f; setTextColor(Color.WHITE); gravity = Gravity.CENTER
        }
        val subtitle = TextView(this).apply {
            text = companyName?.takeIf { it.isNotBlank() } ?: "AUTHORIZED ANDROID TERMINAL"
            textSize = 13f; setTextColor(Color.rgb(148, 163, 184)); gravity = Gravity.CENTER
            setPadding(0, 6, 0, 16)
        }
        previewView = PreviewView(this).apply { implementationMode = PreviewView.ImplementationMode.COMPATIBLE }
        status = TextView(this).apply {
            text = "Preparing local face models…"; textSize = 17f; setTextColor(Color.WHITE)
            gravity = Gravity.CENTER; setPadding(8, 16, 8, 4)
        }
        detail = TextView(this).apply {
            text = "YuNet detection and SFace embedding run on this device."
            textSize = 12f; setTextColor(Color.rgb(148, 163, 184))
            gravity = Gravity.CENTER; setPadding(8, 4, 8, 8)
        }
        val logout = Button(this).apply { text = "Sign out"; setOnClickListener { signOut() } }
        root.addView(heading, matchWrap()); root.addView(subtitle, matchWrap())
        root.addView(previewView, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(status, matchWrap()); root.addView(detail, matchWrap()); root.addView(logout, matchWrap())
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
            startCamera() else permission.launch(Manifest.permission.CAMERA)
    }

    private fun signOut() {
        stopCamera()
        val token = authStore.token()
        authStore.clearToken()
        if (token.isNullOrBlank()) { showLogin(); return }
        cameraExecutor.execute {
            try { TerminalApi.logout(token) } catch (_: Exception) { }
            runOnUiThread { showLogin("Signed out.") }
        }
    }

    private fun startCamera() {
        status.text = "Loading YuNet and SFace models…"
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            val provider = future.get()
            cameraProvider = provider
            cameraExecutor.execute {
                try {
                    val engine = LocalFaceEngine(applicationContext)
                    runOnUiThread { if (!isFinishing && !isDestroyed) bindCamera(provider, engine) }
                } catch (error: Exception) {
                    runOnUiThread { status.text = "Face engine could not start"; detail.text = error.message ?: error.javaClass.simpleName }
                }
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun bindCamera(provider: ProcessCameraProvider, engine: LocalFaceEngine) {
        val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
        val analysis = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setTargetResolution(android.util.Size(640, 480)).build()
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
                    is CameraFrameAnalyzer.Result.Failure -> { status.text = "Local inference error"; detail.text = result.message }
                }
            }
        })
        try {
            provider.unbindAll()
            provider.bindToLifecycle(this, CameraSelector.DEFAULT_FRONT_CAMERA, preview, analysis)
            imageAnalysis = analysis
            status.text = "Camera connected • local inference starting"
            detail.text = "Face inference runs locally on this device."
        } catch (error: Exception) {
            analysis.clearAnalyzer(); status.text = "Camera could not start"
            detail.text = error.localizedMessage ?: "Unknown camera error"
        }
    }

    private fun stopCamera() { imageAnalysis?.clearAnalyzer(); imageAnalysis = null; cameraProvider?.unbindAll() }
    private fun matchWrap() = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)

    override fun onDestroy() {
        stopCamera()
        if (::cameraExecutor.isInitialized) cameraExecutor.shutdown()
        super.onDestroy()
    }
}
