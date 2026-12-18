package com.attendease.terminal

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.Gravity
import android.graphics.Color
import android.widget.*
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.BackoffPolicy
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {
    private lateinit var cameraExecutor: ExecutorService
    private lateinit var root: LinearLayout
    private lateinit var previewView: PreviewView
    private lateinit var status: TextView
    private lateinit var detail: TextView
    private lateinit var dataStatus: TextView
    private lateinit var scanButton: Button
    private lateinit var refreshSettingsButton: Button
    private lateinit var authStore: TerminalAuthStore
    private lateinit var offlineStore: TerminalOfflineStore
    private var cameraProvider: ProcessCameraProvider? = null
    private var imageAnalysis: ImageAnalysis? = null
    private var activeCompanyId: Int = -1
    private var offlineMatcher: OfflineAttendanceMatcher? = null
    private var recognitionReady = false

    private val permission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) startCamera() else status.text = "Camera permission is required"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        cameraExecutor = Executors.newSingleThreadExecutor()
        authStore = TerminalAuthStore(applicationContext)
        offlineStore = TerminalOfflineStore(applicationContext)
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
                        val tokenValue = response.getString("access_token")
                        val companyId = response.getInt("company_id")
                        authStore.save(tokenValue)
                        runOnUiThread { showTerminal(response.optString("company_name"), companyId) }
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
                val companyId = profile.getInt("company_id")
                runOnUiThread { showTerminal(profile.optString("company_name"), companyId) }
            } catch (_: Exception) {
                authStore.clearToken()
                runOnUiThread { showLogin("Your terminal session has expired or was revoked. Please sign in again.") }
            }
        }
    }

    private fun showTerminal(companyName: String?, companyId: Int) {
        activeCompanyId = companyId
        root.removeAllViews()
        val heading = TextView(this).apply {
            text = "AtendEase"; textSize = 28f; setTextColor(Color.WHITE); gravity = Gravity.CENTER
        }
        val subtitle = TextView(this).apply {
            text = companyName?.takeIf { it.isNotBlank() } ?: "AUTHORIZED ANDROID TERMINAL"
            textSize = 13f; setTextColor(Color.rgb(148, 163, 184)); gravity = Gravity.CENTER
            setPadding(0, 6, 0, 8)
        }
        previewView = PreviewView(this).apply { implementationMode = PreviewView.ImplementationMode.COMPATIBLE }
        status = TextView(this).apply {
            text = "Preparing local face models…"; textSize = 16f; setTextColor(Color.WHITE)
            gravity = Gravity.CENTER; setPadding(8, 10, 8, 2)
        }
        detail = TextView(this).apply {
            text = "YuNet detection and SFace embedding run on this device."
            textSize = 12f; setTextColor(Color.rgb(148, 163, 184)); gravity = Gravity.CENTER
            setPadding(8, 2, 8, 4)
        }
        dataStatus = TextView(this).apply {
            text = "Employee data not downloaded yet."
            textSize = 12f; setTextColor(Color.rgb(203, 213, 225)); gravity = Gravity.CENTER
            setPadding(4, 4, 4, 4)
        }
        val download = Button(this).apply {
            text = "Download / refresh employee data"
            setOnClickListener { downloadEmployeeData(this) }
        }
        scanButton = Button(this).apply {
            text = "Scan"
            visibility = android.view.View.GONE
            setOnClickListener {
                val matcher = offlineMatcher
                if (matcher?.armManualScan() == true) {
                    text = "Scanning…"
                    status.text = "Position one employee in front of the camera."
                }
            }
        }
        refreshSettingsButton = Button(this).apply {
            text = "Refresh attendance settings"
            setOnClickListener { refreshTerminalSettings(this) }
        }
        val sync = Button(this).apply {
            text = "Sync pending attendance"
            setOnClickListener { scheduleOfflinePunchSync(); dataStatus.text = "Attendance sync queued." }
        }
        val logout = Button(this).apply { text = "Sign out"; setOnClickListener { signOut() } }
        root.addView(heading, matchWrap()); root.addView(subtitle, matchWrap())
        root.addView(previewView, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
        root.addView(status, matchWrap()); root.addView(detail, matchWrap())
        root.addView(dataStatus, matchWrap()); root.addView(download, matchWrap())
        root.addView(refreshSettingsButton, matchWrap()); root.addView(scanButton, matchWrap())
        root.addView(sync, matchWrap()); root.addView(logout, matchWrap())
        showStoredBundleSummary()
        scheduleOfflinePunchSync()
        // Fetch the latest company settings on every online terminal launch.
        refreshTerminalSettings(refreshSettingsButton)
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
            startCamera() else permission.launch(Manifest.permission.CAMERA)
    }

    private fun showStoredBundleSummary() {
        cameraExecutor.execute {
            try {
                val stored = offlineStore.read()
                if (stored == null || stored.optInt("company_id") != activeCompanyId) {
                    recognitionReady = false
                    runOnUiThread { dataStatus.text = "Employee data not downloaded yet." }
                } else {
                    loadRecognitionData(stored)
                    runOnUiThread {
                        dataStatus.text = "Saved: ${stored.optInt("employee_count")} employees • ${stored.optInt("template_count")} face templates • ${offlineStore.pendingPunchCount()} pending offline punches"
                        status.text = "Offline face recognition ready"
                    }
                }
            } catch (error: Exception) {
                runOnUiThread { dataStatus.text = "Saved employee data could not be opened: ${error.message}" }
            }
        }
    }


    private fun loadRecognitionData(bundle: JSONObject) {
        require(bundle.optInt("company_id") == activeCompanyId) { "Saved directory belongs to another company." }
        val employees = bundle.getJSONArray("employees")
        val templates = bundle.getJSONArray("templates")
        require(templates.length() > 0) { "No compatible face templates are available." }
        offlineMatcher = OfflineAttendanceMatcher(offlineStore, bundle) { title, message, pending ->
            runOnUiThread {
                status.text = title
                detail.text = message
                if (title.contains("punch saved offline", ignoreCase = true) && offlineMatcher?.manualScanRequired == true)
                    scanButton.text = "Scan"
                dataStatus.text = bundle.optInt("employee_count").toString() + " employees • " + pending + " pending offline punches"
                if (pending > 0) scheduleOfflinePunchSync()
            }
        }
        recognitionReady = true
        runOnUiThread {
            scanButton.visibility = if (offlineMatcher?.manualScanRequired == true) android.view.View.VISIBLE else android.view.View.GONE
            scanButton.text = "Scan"
        }
    }

    private fun refreshTerminalSettings(button: Button) {
        val token = authStore.token()
        if (token.isNullOrBlank()) { dataStatus.text = "Please sign in again."; return }
        button.isEnabled = false
        dataStatus.text = "Refreshing company attendance settings…"
        cameraExecutor.execute {
            try {
                val config = TerminalApi.terminalConfig(token)
                offlineStore.updateTerminalConfig(config)
                val saved = offlineStore.read() ?: throw IllegalStateException("Saved settings could not be reopened.")
                loadRecognitionData(saved)
                runOnUiThread {
                    dataStatus.text = "Attendance settings updated from Admin Dashboard."
                    button.isEnabled = true
                }
            } catch (error: Exception) {
                runOnUiThread {
                    dataStatus.text = "Settings refresh failed: " + (error.message ?: "Please try again.")
                    button.isEnabled = true
                }
            }
        }
    }

    private fun downloadEmployeeData(button: Button) {
        val token = authStore.token()
        if (token.isNullOrBlank()) { dataStatus.text = "Please sign in again."; return }
        button.isEnabled = false
        dataStatus.text = "Downloading company employee data securely…"
        cameraExecutor.execute {
            try {
                val bundle = TerminalApi.offlineBundle(token)
                validateBundle(bundle)
                offlineStore.save(bundle)
                val savedBundle = offlineStore.read() ?: throw IllegalStateException("Saved employee data could not be reopened.")
                loadRecognitionData(savedBundle)
                val employees = bundle.getJSONArray("employees").length()
                val templates = bundle.getJSONArray("templates").length()
                runOnUiThread {
                    dataStatus.text = "Download complete: $employees employees • $templates face templates • ${offlineStore.pendingPunchCount()} pending offline punches."
                    status.text = "Offline face recognition ready"
                    button.isEnabled = true
                }
            } catch (error: Exception) {
                runOnUiThread {
                    dataStatus.text = "Download failed: ${error.message ?: "Please try again."}"
                    button.isEnabled = true
                }
            }
        }
    }

    private fun validateBundle(bundle: JSONObject) {
        require(bundle.getInt("bundle_schema_version") == 1) { "Unsupported employee data format." }
        require(bundle.getInt("company_id") == activeCompanyId) { "Downloaded data belongs to a different company." }
        require(bundle.getString("model_version") == LocalFaceEngine.MODEL_VERSION) { "Face model version does not match this app." }
        val threshold = bundle.getDouble("similarity_threshold")
        require(threshold in 0.0..1.0) { "Invalid face matching threshold." }
        val employees = bundle.getJSONArray("employees")
        val activeIds = mutableSetOf<Int>()
        for (i in 0 until employees.length()) {
            val employee = employees.getJSONObject(i)
            val id = employee.getInt("id")
            require(id > 0 && activeIds.add(id)) { "Employee list contains an invalid or duplicate ID." }
            require(employee.optString("employee_code").isNotBlank() && employee.optString("full_name").isNotBlank()) {
                "Employee record is incomplete."
            }
        }
        val templates = bundle.getJSONArray("templates")
        val templateIds = mutableSetOf<Int>()
        for (i in 0 until templates.length()) {
            val item = templates.getJSONObject(i)
            val id = item.getInt("employee_id")
            require(id in activeIds && templateIds.add(id)) { "Face template does not match an active company employee." }
            val vector = item.getJSONArray("embedding")
            require(vector.length() == LocalFaceEngine.EMBEDDING_SIZE) { "Invalid face template dimensions." }
            var norm = 0.0
            for (j in 0 until vector.length()) {
                val value = vector.getDouble(j)
                require(value.isFinite()) { "Face template contains an invalid number." }
                norm += value * value
            }
            require(norm > 1e-12) { "Face template vector is empty." }
        }
        require(bundle.has("terminal_config") && bundle.has("shift_rules")) { "Attendance settings are missing." }
    }


    private fun scheduleOfflinePunchSync() {
        if (authStore.token().isNullOrBlank()) return
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val request = OneTimeWorkRequestBuilder<OfflinePunchSyncWorker>()
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, java.util.concurrent.TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(applicationContext).enqueueUniqueWork(
            "attendease-offline-punch-sync",
            ExistingWorkPolicy.KEEP,
            request,
        )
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
                        if (recognitionReady) offlineMatcher?.process(result.vector, result.inferenceMs)
                        else {
                            status.text = "Download employee data to enable recognition"
                            detail.text = "SFace embedding ready • " + result.inferenceMs + " ms"
                        }
                    }
                    is CameraFrameAnalyzer.Result.NoFace -> {
                        offlineMatcher?.onFaceMissing()
                        status.text = "Position your face in the camera"
                        detail.text = "No face detected • ${result.inferenceMs} ms"
                    }
                    is CameraFrameAnalyzer.Result.MultipleFaces -> {
                        offlineMatcher?.onFacePresentButUnusable()
                        status.text = "Only one person should be in frame"
                        detail.text = "Multiple faces detected • ${result.inferenceMs} ms"
                    }
                    is CameraFrameAnalyzer.Result.Failure -> {
                        offlineMatcher?.onFacePresentButUnusable()
                        status.text = "Local inference error"; detail.text = result.message
                    }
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
