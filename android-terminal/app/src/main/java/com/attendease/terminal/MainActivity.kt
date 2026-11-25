package com.attendease.terminal

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.widget.*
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
    private lateinit var status: TextView
    private lateinit var detail: TextView
    private lateinit var previewView: PreviewView
    private val store by lazy { EncryptedTerminalStore(this) }
    private val config by lazy { TerminalConfig(this) }
    private var faceEngine: LocalFaceEngine? = null
    private val processing = AtomicBoolean(false)
    private var lastMessageAt = 0L
    private var provisionedCompanyId = 0L
    private var templates: List<EncryptedTerminalStore.EmployeeTemplate> = emptyList()
    @Volatile private var stableFaceGate: StableFaceGate? = null

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startCamera() else status.text = "Camera permission is required"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cameraExecutor = Executors.newSingleThreadExecutor()
        showLogin()
    }

    private fun baseLayout(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundColor(Color.rgb(15, 23, 42))
        setPadding(28, 36, 28, 28)
    }

    private fun label(value: String, size: Float = 14f): TextView = TextView(this).apply {
        text = value; textSize = size; setTextColor(Color.WHITE)
        gravity = Gravity.CENTER
        setPadding(6, 10, 6, 10)
    }

    private fun showLogin() {
        val root = baseLayout()
        root.addView(label("AtendEase", 30f))
        root.addView(label("ANDROID ATTENDANCE TERMINAL", 12f))
        val url = EditText(this).apply {
            hint = "Backend URL (https://...)"
            setSingleLine()
            setTextColor(Color.WHITE); setHintTextColor(Color.LTGRAY)
            setText(config.baseUrl.takeUnless { it.contains("YOUR-RENDER") } ?: "")
        }
        val username = EditText(this).apply {
            hint = "Terminal username"; setSingleLine()
            setTextColor(Color.WHITE); setHintTextColor(Color.LTGRAY)
        }
        val password = EditText(this).apply {
            hint = "Password"; setSingleLine()
            inputType = 0x00000081
            setTextColor(Color.WHITE); setHintTextColor(Color.LTGRAY)
        }
        status = label("Sign in using the Terminal account created in AtendEase.")
        detail = label("Internet is required for first-time setup. Attendance remains disabled in this setup phase.", 12f)
        val login = Button(this).apply { text = "Sign in & download company data" }
        root.addView(url); root.addView(username); root.addView(password)
        root.addView(login); root.addView(status); root.addView(detail)
        setContentView(root)
        login.setOnClickListener {
            val base = url.text.toString().trim().trimEnd('/')
            val user = username.text.toString().trim()
            val pass = password.text.toString()
            if (!base.startsWith("https://") || user.isBlank() || pass.isBlank()) {
                status.text = "Enter a valid HTTPS backend URL, username and password."
                return@setOnClickListener
            }
            login.isEnabled = false
            status.text = "Signing in…"
            config.baseUrl = base
            Executors.newSingleThreadExecutor().execute {
                try {
                    val api = TerminalApi(base)
                    val session = api.login(user, pass)
                    check(session.role == "terminal" || session.role == "admin") {
                        "Use a Terminal account or an administrator account."
                    }
                    val bundle = api.downloadBundle(session.token)
                    check(bundle.companyId == session.companyId) { "Company mismatch. Provisioning stopped." }
                    check(bundle.modelVersion == LocalFaceEngine.MODEL_VERSION) { "Face model version mismatch. Update the Android app before provisioning." }
                    check(bundle.employees.all { it.embedding.size == 128 }) { "Invalid face template data received from server." }
                    check(bundle.employees.isNotEmpty()) { "No enrolled employee face templates are available for this company." }
                    config.token = session.token
                    config.companyId = session.companyId
                    config.companyName = session.companyName
                    config.similarityThreshold = bundle.threshold
                    config.stabilitySeconds = bundle.stabilitySeconds.coerceIn(1, 10)
                    config.consistentFrames = bundle.consistentFrames.coerceIn(2, 10)
                    config.rearmSeconds = bundle.rearmSeconds.coerceIn(1, 15)
                    config.cooldownMinutes = bundle.cooldownMinutes.coerceIn(0, 60)
                    store.saveDirectory(bundle.companyId, bundle.employees, bundle.modelVersion)
                    stableFaceGate = StableFaceGate(
                        config.consistentFrames,
                        config.stabilitySeconds * 1000L,
                        config.rearmSeconds * 1000L
                    )
                    TerminalSyncScheduler.enqueue(applicationContext)
                    runOnUiThread {
                        login.isEnabled = true
                        templates = bundle.employees
                        provisionedCompanyId = bundle.companyId
                        showTerminal("Connected to ${bundle.companyName}", "${bundle.employees.size} employee face templates downloaded and encrypted on this phone. Model: ${bundle.modelVersion}")
                    }
                } catch (error: Exception) {
                    runOnUiThread {
                        login.isEnabled = true
                        status.text = "Setup failed"
                        detail.text = error.localizedMessage ?: "Could not connect to AtendEase."
                    }
                }
            }
        }
    }

    private fun showTerminal(message: String, info: String) {
        val root = baseLayout()
        root.addView(label("AtendEase", 28f))
        root.addView(label(config.companyName, 18f))
        previewView = PreviewView(this).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
        }
        root.addView(previewView, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        status = label(message, 16f)
        detail = label(info, 12f)
        root.addView(status); root.addView(detail)
        val signOut = Button(this).apply { text = "Sign out" }
        root.addView(signOut)
        signOut.setOnClickListener {
            config.token = null
            templates = emptyList()
            stableFaceGate?.reset()
            stableFaceGate = null
            showLogin()
        }
        setContentView(root)
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) startCamera()
        else permission.launch(Manifest.permission.CAMERA)
    }

    private fun startCamera() {
        status.text = "Loading on-device face recognition…"
        cameraExecutor.execute {
            try {
                faceEngine = LocalFaceEngine(applicationContext)
                runOnUiThread { detail.text = "Local models ready • encrypted company directory loaded" }
            } catch (error: Exception) {
                runOnUiThread { status.text = "Face models unavailable"; detail.text = error.localizedMessage ?: "OpenCV initialization failed" }
            }
        }
        val providerFuture = ProcessCameraProvider.getInstance(this)
        providerFuture.addListener({
            val provider = providerFuture.get()
            val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
            val analysis = ImageAnalysis.Builder().setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST).build()
            analysis.setAnalyzer(cameraExecutor) { image -> analyzeFrame(image) }
            try {
                provider.unbindAll()
                provider.bindToLifecycle(this, CameraSelector.DEFAULT_FRONT_CAMERA, preview, analysis)
                status.text = "Camera connected • ready for local matching"
            } catch (error: Exception) { status.text = "Camera could not start: ${error.localizedMessage}" }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun analyzeFrame(proxy: ImageProxy) {
        if (!processing.compareAndSet(false, true)) { proxy.close(); return }
        try {
            val engine = faceEngine ?: return
            val bgr = imageProxyToBgr(proxy)
            try {
                val vector = engine.embedding(bgr)
                val match = engine.bestMatch(
                    vector,
                    templates.map { it.employeeId to it.embedding },
                    config.similarityThreshold
                )
                val now = System.currentTimeMillis()
                val accepted = stableFaceGate?.observe(match, now)
                if (now - lastMessageAt > 1200 || accepted != null) {
                    lastMessageAt = now
                    val employee = accepted?.let { hit -> templates.firstOrNull { it.employeeId == hit.employeeId } }
                    runOnUiThread {
                        if (employee != null) {
                            try {
                                check(config.companyId == provisionedCompanyId && provisionedCompanyId > 0L) { "Terminal company is not provisioned." }
                                store.validateCooldown(
                                    provisionedCompanyId, employee.employeeId, now, config.cooldownMinutes
                                )
                                val eventType = store.nextPunchType(provisionedCompanyId, employee.employeeId)
                                store.enqueuePunch(
                                    provisionedCompanyId, employee.employeeId, eventType,
                                    accepted!!.similarity, now
                                )
                                TerminalSyncScheduler.enqueue(applicationContext)
                                status.text = "${employee.fullName} • ${eventType} saved"
                                detail.text = "Employee ID ${employee.employeeCode} • securely queued • syncing when online"
                            } catch (error: Exception) {
                                status.text = "Attendance not recorded"
                                detail.text = error.localizedMessage ?: "Could not safely determine the next attendance action."
                            }
                        } else if (match?.matched == true) {
                            status.text = "Face match candidate • verifying stability"
                            detail.text = "Hold position for ${config.stabilitySeconds}s"
                        } else {
                            status.text = "Face detected • no employee match"
                            detail.text = "Keep your face centered and look at the camera"
                        }
                    }
                }
            } catch (error: IllegalArgumentException) {
                val now = System.currentTimeMillis()
                if (now - lastMessageAt > 1200) {
                    lastMessageAt = now
                    runOnUiThread { status.text = error.message ?: "Position your face in the camera" }
                }
            } catch (error: Exception) {
                val now = System.currentTimeMillis()
                if (now - lastMessageAt > 2500) {
                    lastMessageAt = now
                    runOnUiThread { detail.text = "Recognition error: ${error.localizedMessage}" }
                }
            } finally { bgr.release() }
        } finally { proxy.close(); processing.set(false) }
    }

    private fun imageProxyToBgr(image: ImageProxy): Mat {
        require(image.format == android.graphics.ImageFormat.YUV_420_888) { "Unsupported camera image format" }
        val width = image.width; val height = image.height
        val y = image.planes[0]; val u = image.planes[1]; val v = image.planes[2]
        val nv21 = ByteArray(width * height * 3 / 2)
        copyPlane(y.buffer, y.rowStride, y.pixelStride, width, height, nv21, 0)
        var offset = width * height
        for (row in 0 until height / 2) for (col in 0 until width / 2) {
            nv21[offset++] = v.buffer.get(v.buffer.position() + row * v.rowStride + col * v.pixelStride)
            nv21[offset++] = u.buffer.get(u.buffer.position() + row * u.rowStride + col * u.pixelStride)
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
            output[out++] = buffer.get(buffer.position() + row * rowStride + col * pixelStride)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        if (::cameraExecutor.isInitialized) cameraExecutor.shutdown()
    }
}
