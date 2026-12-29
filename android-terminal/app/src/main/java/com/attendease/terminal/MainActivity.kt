package com.attendease.terminal

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.view.Gravity
import android.graphics.Color
import android.widget.*
import android.graphics.drawable.GradientDrawable
import android.view.View
import android.widget.FrameLayout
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
    private lateinit var recentPunch: TextView
    private var textToSpeech: TextToSpeech? = null
    private var ttsReady = false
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
        textToSpeech = TextToSpeech(this) { result ->
            if (result == TextToSpeech.SUCCESS) {
                ttsReady = textToSpeech?.setLanguage(java.util.Locale("en", "IN")) != TextToSpeech.LANG_MISSING_DATA
            }
        }
        offlineStore = TerminalOfflineStore(applicationContext)
        window.statusBarColor = Color.rgb(244, 247, 251)
        window.navigationBarColor = Color.rgb(244, 247, 251)
        window.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.rgb(244, 247, 251))
            setPadding(dp(18), dp(18), dp(18), dp(12))
        }
        setContentView(root)
        val token = authStore.token()
        if (token.isNullOrBlank()) {
            showLogin()
        } else {
            var savedCompanyId = authStore.companyId()
            var savedCompanyName = authStore.companyName()
            if (savedCompanyId <= 0) {
                // Upgrade compatibility: older APK versions stored the company
                // identity only inside the encrypted offline employee bundle.
                val cachedBundle = try { offlineStore.read() } catch (_: Exception) { null }
                if (cachedBundle != null) {
                    savedCompanyId = cachedBundle.optInt("company_id", -1)
                    savedCompanyName = cachedBundle.optString("company_name").takeIf { it.isNotBlank() }
                    if (savedCompanyId > 0) authStore.save(token, savedCompanyId, savedCompanyName)
                }
            }
            if (savedCompanyId > 0) {
                // Never block the attendance terminal on network availability.
                // Local encrypted employee data and face models load immediately.
                showTerminal(savedCompanyName, savedCompanyId)
                validateSavedSessionInBackground(token)
            } else {
                // Compatibility path when no local company identity exists.
                validateSavedSession(token)
            }
        }
    }

    private fun showLogin(message: String? = null) {
        root.removeAllViews()
        root.gravity = Gravity.CENTER_HORIZONTAL
        val brand = TextView(this).apply {
            text = "AtendEase"; textSize = 32f; setTextColor(Color.rgb(25, 50, 77))
            gravity = Gravity.CENTER; typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.BOLD)
        }
        val subtitle = TextView(this).apply {
            text = "ANDROID ATTENDANCE TERMINAL"; textSize = 12f
            setTextColor(Color.rgb(111, 129, 151)); gravity = Gravity.CENTER
            letterSpacing = 0.08f
            setPadding(0, dp(6), 0, dp(28))
        }
        val form = verticalCard().apply {
            setPadding(dp(20), dp(22), dp(20), dp(20))
        }
        val welcome = TextView(this).apply {
            text = "Company sign in"; textSize = 21f; setTextColor(Color.rgb(25, 50, 77))
            typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
        }
        val helper = TextView(this).apply {
            text = "Sign in using your company administrator username and password."
            textSize = 13f; setTextColor(Color.rgb(112, 132, 154)); setPadding(0, dp(6), 0, dp(18))
        }
        val username = EditText(this).apply {
            hint = "Company username"; setSingleLine(); textSize = 16f
            setTextColor(Color.rgb(38, 60, 83)); setHintTextColor(Color.rgb(139, 154, 173))
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.rgb(40, 105, 223))
        }
        val password = EditText(this).apply {
            hint = "Password"
            setSingleLine()
            textSize = 16f
            // Always mask the password; do not offer keyboard suggestions or autofill.
            inputType = android.text.InputType.TYPE_CLASS_TEXT or
                android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD or
                android.text.InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            transformationMethod = android.text.method.PasswordTransformationMethod.getInstance()
            setAutofillHints()
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
            setTextColor(Color.rgb(38, 60, 83)); setHintTextColor(Color.rgb(139, 154, 173))
            backgroundTintList = android.content.res.ColorStateList.valueOf(Color.rgb(40, 105, 223))
        }
        status = TextView(this).apply {
            text = message ?: "Your attendance terminal data stays protected on this device."
            textSize = 13f; setTextColor(Color.rgb(71, 85, 105)); gravity = Gravity.CENTER
            setPadding(0, dp(16), 0, dp(10))
        }
        val login = Button(this).apply {
            text = "SIGN IN"; isAllCaps = false; textSize = 15f
            background = rounded(Color.rgb(40, 105, 223), dp(12))
            setTextColor(Color.WHITE); elevation = dp(2).toFloat()
            setOnClickListener {
                val user = username.text.toString().trim()
                val pass = password.text.toString()
                if (user.isBlank() || pass.isBlank()) {
                    status.text = "Enter your company username and password."; return@setOnClickListener
                }
                isEnabled = false
                status.text = "Signing in securely…"
                cameraExecutor.execute {
                    try {
                        val response = TerminalApi.login(user, pass, authStore.deviceId(), authStore.deviceName()) { message ->
                            runOnUiThread { status.text = message }
                        }
                        val tokenValue = response.getString("access_token")
                        val companyId = response.getInt("company_id")
                        authStore.save(tokenValue, companyId, response.optString("company_name"))
                        runOnUiThread { showTerminal(response.optString("company_name"), companyId) }
                    } catch (error: Exception) {
                        runOnUiThread { status.text = error.message ?: "Sign-in failed."; isEnabled = true }
                    }
                }
            }
        }
        form.addView(welcome, matchWrap()); form.addView(helper, matchWrap())
        form.addView(labelText("USERNAME"), matchWrap()); form.addView(username, matchWrap())
        form.addView(labelText("PASSWORD"), LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(12) })
        form.addView(password, LinearLayout.LayoutParams(-1, dp(52)))
        form.addView(status, matchWrap()); form.addView(login, buttonParams())
        val registerLink = TextView(this).apply {
            text = "New to AtendEase? Create your account"
            textSize = 13f
            setTextColor(Color.rgb(40, 105, 223))
            gravity = Gravity.CENTER
            typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
            setPadding(dp(12), dp(18), dp(12), dp(10))
            isClickable = true
            isFocusable = true
            setOnClickListener {
                startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, android.net.Uri.parse("https://app.atendease.com/?register=1")))
            }
        }
        root.addView(brand, matchWrap()); root.addView(subtitle, matchWrap())
        root.addView(form, matchWrap()); root.addView(registerLink, matchWrap())
    }

    private fun validateSavedSession(token: String) {
        status = TextView(this).apply { text = "Checking saved terminal session…"; setTextColor(Color.WHITE) }
        root.addView(status, matchWrap())
        cameraExecutor.execute {
            try {
                val profile = TerminalApi.renewTerminalSession(token)
                val companyId = profile.getInt("company_id")
                authStore.save(profile.getString("access_token"), companyId, profile.optString("company_name"))
                runOnUiThread { showTerminal(profile.optString("company_name"), companyId) }
            } catch (_: Exception) {
                // Do not discard a saved terminal identity because the backend is
                // sleeping or unreachable. Ask for sign-in only when no local identity exists.
                val companyId = authStore.companyId()
                if (companyId > 0) runOnUiThread { showTerminal(authStore.companyName(), companyId) }
                else runOnUiThread { showLogin("Connect to the internet to complete this terminal sign-in.") }
            }
        }
    }

    private fun validateSavedSessionInBackground(token: String) {
        cameraExecutor.execute {
            try {
                val profile = TerminalApi.renewTerminalSession(token)
                val companyId = profile.getInt("company_id")
                authStore.save(profile.getString("access_token"), companyId, profile.optString("company_name"))
            } catch (_: Exception) {
                // Offline scanning remains available. A failed background check
                // must never clear local credentials or interrupt the camera.
                runOnUiThread {
                    if (::dataStatus.isInitialized) {
                        dataStatus.text = "Offline mode • saved terminal data remains available"
                    }
                }
            }
        }
    }

    private fun showTerminal(companyName: String?, companyId: Int) {
        activeCompanyId = companyId
        root.removeAllViews()
        root.orientation = LinearLayout.VERTICAL

        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val settingsButton = Button(this).apply {
            text = "☰"; textSize = 23f; isAllCaps = false
            background = rounded(Color.WHITE, dp(12)); setTextColor(Color.rgb(23, 52, 79))
            minWidth = dp(48); minimumHeight = dp(48); elevation = dp(1).toFloat()
        }
        val brandColumn = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        val heading = TextView(this).apply {
            text = "AtendEase"; textSize = 26f; setTextColor(Color.rgb(24, 43, 69))
            typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.BOLD)
        }
        val subtitle = TextView(this).apply {
            text = companyName?.takeIf { it.isNotBlank() } ?: "AUTHORIZED TERMINAL"
            textSize = 12f; setTextColor(Color.rgb(100, 116, 139)); maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END
        }
        brandColumn.addView(heading, matchWrap()); brandColumn.addView(subtitle, matchWrap())
        val onlineChip = TextView(this).apply {
            text = "●  READY"; textSize = 11f; setTextColor(Color.rgb(5, 150, 105))
            background = rounded(Color.rgb(220, 252, 231), dp(20))
            setPadding(dp(12), dp(8), dp(12), dp(8)); gravity = Gravity.CENTER
        }
        header.addView(settingsButton, LinearLayout.LayoutParams(dp(48), dp(48)).apply { rightMargin = dp(12) })
        header.addView(brandColumn, LinearLayout.LayoutParams(0, -2, 1f))
        header.addView(onlineChip, LinearLayout.LayoutParams(-2, -2))
        root.addView(header, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(12) })

        val cameraCard = FrameLayout(this).apply {
            background = rounded(Color.WHITE, dp(18))
            clipToOutline = true
            elevation = dp(2).toFloat()
        }
        previewView = PreviewView(this).apply {
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
            scaleType = PreviewView.ScaleType.FILL_CENTER
        }
        cameraCard.addView(previewView, FrameLayout.LayoutParams(-1, -1))
        val cameraHint = TextView(this).apply {
            text = "FACE SCAN"; textSize = 10f; letterSpacing = 0.12f
            setTextColor(Color.rgb(24, 43, 69)); background = rounded(Color.argb(220, 255, 255, 255), dp(20))
            setPadding(dp(12), dp(7), dp(12), dp(7))
        }
        cameraCard.addView(cameraHint, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.START).apply {
            setMargins(dp(12), dp(12), dp(12), dp(12))
        })
        scanButton = Button(this).apply {
            text = "Scan"; isAllCaps = false; textSize = 15f; visibility = View.GONE
            background = rounded(Color.rgb(37, 99, 235), dp(14)); setTextColor(Color.WHITE)
            elevation = dp(5).toFloat()
            setOnClickListener {
                val matcher = offlineMatcher
                if (matcher?.armManualScan() == true) {
                    text = "Scanning…"; status.text = "Position one employee in front of the camera."
                }
            }
        }
        cameraCard.addView(scanButton, FrameLayout.LayoutParams(-1, dp(52), Gravity.BOTTOM).apply {
            setMargins(dp(16), dp(8), dp(16), dp(16))
        })
        root.addView(cameraCard, LinearLayout.LayoutParams(-1, 0, 1f).apply { bottomMargin = dp(10) })

        val feedbackCard = verticalCard().apply { setPadding(dp(14), dp(12), dp(14), dp(12)) }
        status = TextView(this).apply {
            text = "Preparing local face models…"; textSize = 17f; setTextColor(Color.rgb(24, 43, 69))
            gravity = Gravity.CENTER; typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.NORMAL)
        }
        detail = TextView(this).apply {
            text = "Face recognition runs securely on this device."
            textSize = 12f; setTextColor(Color.rgb(100, 116, 139)); gravity = Gravity.CENTER
            setPadding(0, dp(4), 0, 0)
        }
        feedbackCard.addView(status, matchWrap()); feedbackCard.addView(detail, matchWrap())
        recentPunch = TextView(this).apply {
            text = "No punches recorded in this session"
            textSize = 13f; setTextColor(Color.rgb(103, 119, 138))
            gravity = Gravity.CENTER; setPadding(0, dp(10), 0, 0)
        }
        feedbackCard.addView(recentPunch, matchWrap())
        root.addView(feedbackCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })

        val dataCard = horizontalCard()
        dataStatus = TextView(this).apply {
            text = "Employee data not downloaded yet."; textSize = 12f
            setTextColor(Color.rgb(71, 85, 105)); gravity = Gravity.CENTER_VERTICAL
        }
        dataCard.addView(labelText("LOCAL DATA"), LinearLayout.LayoutParams(dp(84), -2))
        dataCard.addView(dataStatus, LinearLayout.LayoutParams(0, -2, 1f))
        root.addView(dataCard, LinearLayout.LayoutParams(-1, -2).apply { bottomMargin = dp(8) })

        val menuActionButton = Button(this)
        refreshSettingsButton = menuActionButton
        settingsButton.setOnClickListener {
            val menu = PopupMenu(this, settingsButton)
            menu.menu.add("Sync now").setOnMenuItemClickListener {
                syncAllTerminalData(menuActionButton); true
            }
            menu.menu.add("Check for app updates").setOnMenuItemClickListener {
                AppUpdateManager.check(this, cameraExecutor, onStatus = { message ->
                    runOnUiThread { if (::dataStatus.isInitialized) dataStatus.text = message }
                })
                true
            }
            menu.menu.add("Sign out").setOnMenuItemClickListener {
                signOut(); true
            }
            menu.show()
        }

        showStoredBundleSummary()
        syncAllTerminalData(menuActionButton)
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
                        stored.optJSONObject("latest_punch")?.let { showRecentPunch(it, false) }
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
                val isInPunch = title.startsWith("IN punch saved offline", ignoreCase = true)
                val isOutPunch = title.startsWith("OUT punch saved offline", ignoreCase = true)
                if (isInPunch || isOutPunch) {
                    val event = JSONObject().apply {
                        put("event_type", if (isInPunch) "IN" else "OUT")
                        put("employee_details", message)
                    }
                    showRecentPunch(event, true)
                    speakPunchConfirmation(if (isInPunch) "IN" else "OUT", message.substringBefore(" •"))
                }
                if ((isInPunch || isOutPunch) && offlineMatcher?.manualScanRequired == true)
                    scanButton.text = "Scan"
                dataStatus.text = bundle.optInt("employee_count").toString() + " employees • " + pending + " pending offline punches"
                if (pending > 0) scheduleOfflinePunchSync()
            }
        }
        recognitionReady = true
        runOnUiThread {
            scanButton.visibility = if (offlineMatcher?.manualScanRequired == true) View.VISIBLE else View.GONE
            scanButton.text = "Scan"
        }
    }

    private fun showRecentPunch(event: JSONObject, announce: Boolean) {
        val type = event.optString("event_type")
        val isIn = type == "IN"
        val colour = if (isIn) Color.rgb(22, 163, 74) else Color.rgb(220, 38, 38)
        recentPunch.text = (if (isIn) "✓  IN  •  " else "↗  OUT  •  ") +
            event.optString("employee_details", event.optString("employee_name"))
        recentPunch.setTextColor(colour)
        recentPunch.background = rounded(if (isIn) Color.rgb(220, 252, 231) else Color.rgb(254, 226, 226), dp(10))
        recentPunch.setPadding(dp(10), dp(9), dp(10), dp(9))
    }

    private fun speakPunchConfirmation(type: String, employeeName: String) {
        if (!ttsReady) return
        val phrase = "$employeeName, punch $type recorded"
        textToSpeech?.speak(phrase, TextToSpeech.QUEUE_FLUSH, null, "punch-${System.currentTimeMillis()}")
    }

    /**
     * One terminal sync: upload durable offline punches first, then download the
     * latest employee directory, face templates, attendance settings and server
     * punch sequence in one company-scoped bundle.
     */
    private fun syncAllTerminalData(button: Button) {
        val token = authStore.token()
        if (token.isNullOrBlank()) { dataStatus.text = "Please sign in again."; return }
        button.isEnabled = false
        dataStatus.text = "Syncing employees, settings and attendance…"
        cameraExecutor.execute {
            try {
                var remaining = offlineStore.pendingPunchCount()
                var batches = 0
                while (remaining > 0 && batches < 20) {
                    val batch = offlineStore.pendingPunchBatch(100)
                    if (batch.length() == 0) break
                    val response = TerminalApi.syncOfflinePunches(token, batch)
                    val results = response.optJSONArray("results")
                        ?: throw IllegalStateException("Attendance sync response did not contain event results.")
                    offlineStore.applySyncResults(results)
                    val nextRemaining = offlineStore.pendingPunchCount()
                    if (nextRemaining >= remaining) {
                        throw IllegalStateException("Some offline punches could not be synchronised. They remain safely stored on this device.")
                    }
                    remaining = nextRemaining
                    batches++
                }
                if (remaining > 0) {
                    throw IllegalStateException("There are still $remaining offline punches waiting to sync. Please tap Sync now again.")
                }
                val bundle = TerminalApi.offlineBundle(token)
                validateBundle(bundle)
                offlineStore.save(bundle)
                val savedBundle = offlineStore.read()
                    ?: throw IllegalStateException("The updated offline data could not be reopened.")
                loadRecognitionData(savedBundle)
                val employees = savedBundle.getJSONArray("employees").length()
                val templates = savedBundle.getJSONArray("templates").length()
                runOnUiThread {
                    dataStatus.text = "Synced: $employees employees • $templates face templates • ${offlineStore.pendingPunchCount()} pending offline punches"
                    status.text = "Offline face recognition ready"
                    button.isEnabled = true
                }
                checkForUpdatesAfterSync()
            } catch (error: Exception) {
                runOnUiThread {
                    dataStatus.text = "Sync incomplete: ${error.message ?: "Please try again."} Offline scanning remains available."
                    button.isEnabled = true
                }
                // Keep durable punch delivery/reconciliation scheduled for the next
                // period of connectivity; no scan is made dependent on this request.
                scheduleOfflinePunchSync()
            }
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

    private fun checkForUpdatesAfterSync() {
        if (isFinishing || isDestroyed) return
        AppUpdateManager.check(this, cameraExecutor, { message ->
            runOnUiThread { if (::dataStatus.isInitialized) dataStatus.text = message }
        }, showUpToDateDialog = false, silentFailure = true)
    }

    override fun onResume() {
        super.onResume()
        val prefs = getSharedPreferences("attendease_update_checks", MODE_PRIVATE)
        if (prefs.getBoolean("check_after_background_sync", false)) {
            prefs.edit().putBoolean("check_after_background_sync", false).apply()
            root.post { checkForUpdatesAfterSync() }
        }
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

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun rounded(color: Int, radius: Int): GradientDrawable =
        GradientDrawable().apply { setColor(color); cornerRadius = radius.toFloat() }

    private fun verticalCard(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        background = rounded(Color.WHITE, dp(16))
        elevation = dp(1).toFloat()
    }

    private fun horizontalCard(): LinearLayout = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        background = rounded(Color.WHITE, dp(14))
        setPadding(dp(12), dp(11), dp(12), dp(11))
    }

    private fun labelText(value: String): TextView = TextView(this).apply {
        text = value; textSize = 10f; letterSpacing = 0.08f
        setTextColor(Color.rgb(100, 116, 139))
        typeface = android.graphics.Typeface.create("sans-serif-medium", android.graphics.Typeface.BOLD)
    }

    private fun buttonParams() = LinearLayout.LayoutParams(-1, dp(50)).apply { topMargin = dp(8) }

    private fun matchWrap() = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT)

    override fun onDestroy() {
        stopCamera()
        textToSpeech?.stop()
        textToSpeech?.shutdown()
        if (::cameraExecutor.isInitialized) cameraExecutor.shutdown()
        super.onDestroy()
    }
}
