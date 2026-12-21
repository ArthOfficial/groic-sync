package com.groic.sync

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    companion object {
        private const val PREFS_NAME = "groic_prefs"
        private const val KEY_SERVER_URL = "server_url"
        private const val REQ_POST_NOTIFICATIONS = 1001
        private const val CHAT_CHANNEL_ID = "groic_chat_channel"
        private const val EXTRA_OPEN_CHAT = "extra_open_chat"
        private const val EXTRA_OPEN_QUEUE = "extra_open_queue"
    }

    private var chatNotifCounter = 5000

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: BackgroundWebView
    private var fullscreenView: View? = null
    private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        window.statusBarColor = Color.parseColor("#0D0D10")
        window.navigationBarColor = Color.parseColor("#0D0D10")

        requestNotificationPermissionIfNeeded()
        ensureChatNotificationChannel()

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0D0D10"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        // Prevent Android 15+ edge-to-edge status bar, gesture/nav bar, notch, or keyboard from overlapping buttons
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or
                    WindowInsetsCompat.Type.displayCutout() or
                    WindowInsetsCompat.Type.ime()
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        webView = BackgroundWebView(this).apply {
            setBackgroundColor(Color.parseColor("#0D0D10"))
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.allowFileAccess = false
            // Always fetch the latest Groic web UI instead of serving stale cached HTML/JS
            settings.cacheMode = WebSettings.LOAD_NO_CACHE
            clearCache(true)
            // Clean Chrome mobile UA (without '; wv') so YouTube embeds & sign-in work properly
            settings.userAgentString = settings.userAgentString.replace("; wv", "")

            val targetWebView = this
            CookieManager.getInstance().apply {
                setAcceptCookie(true)
                setAcceptThirdPartyCookies(targetWebView, true)
            }

            addJavascriptInterface(GroicJsBridge(), "GroicAndroid")

            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    // Keep Page Visibility reporting visible inside background WebView
                    view?.evaluateJavascript(
                        """
                        (function() {
                          try {
                            Object.defineProperty(document, 'hidden', { get: function() { return false; }, configurable: true });
                            Object.defineProperty(document, 'visibilityState', { get: function() { return 'visible'; }, configurable: true });
                          } catch (e) {}
                        })();
                        """.trimIndent(),
                        null
                    )
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    if (request?.isForMainFrame == true) {
                        runOnUiThread {
                            showServerUrlDialog(
                                "Could not reach server (${error?.description ?: "offline"}). Update your Groic server URL below:"
                            )
                        }
                    }
                }
            }

            webChromeClient = object : WebChromeClient() {
                override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                    if (fullscreenView != null) {
                        callback?.onCustomViewHidden()
                        return
                    }
                    fullscreenView = view
                    fullscreenCallback = callback
                    rootContainer.addView(
                        view,
                        FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT,
                            FrameLayout.LayoutParams.MATCH_PARENT
                        )
                    )
                }

                override fun onHideCustomView() {
                    fullscreenView?.let { rootContainer.removeView(it) }
                    fullscreenView = null
                    fullscreenCallback?.onCustomViewHidden()
                    fullscreenCallback = null
                }
            }
        }

        rootContainer.addView(webView)
        setContentView(rootContainer)

        PlaybackForegroundService.mediaActionListener = { action ->
            runOnUiThread {
                webView.onResume()
                webView.resumeTimers()
                webView.evaluateJavascript(
                    "window.GroicBridge && window.GroicBridge.handleMediaAction('$action');",
                    null
                )
            }
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (fullscreenView != null) {
                    fullscreenCallback?.onCustomViewHidden()
                    return
                }
                // Ask web app to minimize active room to Homepage (keeping playback alive);
                // if already on Homepage, move app to background without stopping audio.
                webView.evaluateJavascript(
                    "(window.GroicBridge && window.GroicBridge.handleBackPress) ? window.GroicBridge.handleBackPress() : 'home';"
                ) { result ->
                    val state = result?.trim()?.trim('"')
                    if (state != "minimized") {
                        moveTaskToBack(true)
                    }
                }
            }
        })

        val savedUrl = getConfiguredServerUrl()
        if (savedUrl.isNotBlank()) {
            loadAppUrl(savedUrl, intent)
        } else {
            showServerUrlDialog("Enter your Groic web server URL (for example your Render URL or live tunnel URL):")
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.getBooleanExtra(EXTRA_OPEN_CHAT, false)) {
            webView.evaluateJavascript(
                "window.GroicBridge && window.GroicBridge.openChatTab();",
                null
            )
            return
        }
        if (intent.getBooleanExtra(EXTRA_OPEN_QUEUE, false)) {
            webView.evaluateJavascript(
                "window.GroicBridge && window.GroicBridge.openQueueTab();",
                null
            )
            return
        }
        val savedUrl = getConfiguredServerUrl()
        if (savedUrl.isNotBlank() && intent.data != null) {
            loadAppUrl(savedUrl, intent)
        }
    }

    override fun onPause() {
        webView.evaluateJavascript("window.__groicAppInBackground = true;", null)
        // Do NOT pause WebView or timers when in a room / playing music!
        if (!webView.keepAliveInBackground) {
            webView.onPause()
        } else {
            webView.onResume()
            webView.resumeTimers()
        }
        super.onPause()
    }

    override fun onStop() {
        super.onStop()
        if (webView.keepAliveInBackground) {
            webView.onResume()
            webView.resumeTimers()
        }
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        webView.resumeTimers()
        webView.evaluateJavascript("window.__groicAppInBackground = false;", null)
    }

    override fun onDestroy() {
        PlaybackForegroundService.mediaActionListener = null
        stopService(Intent(this, PlaybackForegroundService::class.java))
        webView.destroy()
        super.onDestroy()
    }

    private fun getConfiguredServerUrl(): String {
        val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        val stored = prefs.getString(KEY_SERVER_URL, "")?.trim().orEmpty()
        return stored.ifBlank { BuildConfig.DEFAULT_SERVER_URL.trim() }
    }

    private fun saveServerUrl(url: String) {
        getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
            .edit()
            .putString(KEY_SERVER_URL, url.trim().trimEnd('/'))
            .apply()
    }

    private fun loadAppUrl(baseUrl: String, intent: Intent?) {
        val cleanBase = baseUrl.trim().trimEnd('/')
        val deepLinkRoom = intent?.data?.getQueryParameter("room")
            ?: intent?.data?.lastPathSegment?.takeIf { intent.data?.scheme == "groic" }

        val target = if (!deepLinkRoom.isNullOrBlank()) {
            "$cleanBase/?room=$deepLinkRoom"
        } else {
            cleanBase
        }
        webView.loadUrl(target)
    }

    private fun showServerUrlDialog(message: String) {
        val current = getConfiguredServerUrl()
        val input = EditText(this).apply {
            hint = "https://your-groic-server.onrender.com"
            setText(current)
            setSingleLine(true)
            setPadding(40, 32, 40, 32)
        }

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 8)
            addView(
                TextView(this@MainActivity).apply {
                    text = message
                    textSize = 14f
                    setPadding(0, 0, 0, 20)
                }
            )
            addView(input)
        }

        AlertDialog.Builder(this)
            .setTitle("Groic Server URL")
            .setView(container)
            .setCancelable(current.isNotBlank())
            .setPositiveButton("Connect") { _, _ ->
                val entered = input.text.toString().trim()
                if (!entered.startsWith("http://") && !entered.startsWith("https://")) {
                    Toast.makeText(this, "URL must start with http:// or https://", Toast.LENGTH_LONG).show()
                    showServerUrlDialog(message)
                    return@setPositiveButton
                }
                saveServerUrl(entered)
                loadAppUrl(entered, intent)
            }
            .show()
    }

    private fun ensureChatNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHAT_CHANNEL_ID,
                "Room Chat Messages",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Notifications when someone sends a chat message in your Groic room"
            }
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(channel)
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(
                    this,
                    Manifest.permission.POST_NOTIFICATIONS
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    REQ_POST_NOTIFICATIONS
                )
            }
        }
    }

    inner class GroicJsBridge {
        @JavascriptInterface
        fun updatePlayback(payloadJson: String) {
            try {
                val json = JSONObject(payloadJson)
                val inRoom = json.optBoolean("inRoom", false)
                val hasTrack = json.optBoolean("hasTrack", false)
                val isPlaying = json.optBoolean("isPlaying", false)
                val title = json.optString("title", "Groic Room")
                val artist = json.optString("artist", "Listening together")

                // Keep WebView alive whenever in a room or playing so auto-advance works in background
                webView.keepAliveInBackground = inRoom || hasTrack

                runOnUiThread {
                    if (!hasTrack && !inRoom) {
                        val stopIntent = Intent(this@MainActivity, PlaybackForegroundService::class.java).apply {
                            action = PlaybackForegroundService.ACTION_STOP
                        }
                        startService(stopIntent)
                        return@runOnUiThread
                    }

                    if (!hasTrack) {
                        // In a room, idle — don't show empty notification yet
                        return@runOnUiThread
                    }

                    val serviceIntent = Intent(this@MainActivity, PlaybackForegroundService::class.java).apply {
                        action = PlaybackForegroundService.ACTION_UPDATE
                        putExtra(PlaybackForegroundService.EXTRA_TITLE, title)
                        putExtra(PlaybackForegroundService.EXTRA_ARTIST, artist)
                        putExtra(PlaybackForegroundService.EXTRA_IS_PLAYING, isPlaying)
                    }
                    ContextCompat.startForegroundService(this@MainActivity, serviceIntent)
                }
            } catch (_: Exception) {
            }
        }

        @JavascriptInterface
        fun openServerSettings() {
            runOnUiThread {
                showServerUrlDialog("Change your Groic server URL:")
            }
        }

        @JavascriptInterface
        fun showChatNotification(sender: String, message: String, roomName: String) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.POST_NOTIFICATIONS
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                return
            }

            runOnUiThread {
                val tapIntent = Intent(this@MainActivity, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra(EXTRA_OPEN_CHAT, true)
                }
                val pending = PendingIntent.getActivity(
                    this@MainActivity,
                    chatNotifCounter,
                    tapIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )

                val title = if (roomName.isNotBlank()) "$sender · $roomName" else sender
                val notification = NotificationCompat.Builder(this@MainActivity, CHAT_CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_music_note)
                    .setContentTitle(title)
                    .setContentText(message)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(message))
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setAutoCancel(true)
                    .setContentIntent(pending)
                    .build()

                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(chatNotifCounter++, notification)
            }
        }

        @JavascriptInterface
        fun showSuggestionNotification(sender: String, songTitle: String, roomName: String) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(
                    this@MainActivity,
                    Manifest.permission.POST_NOTIFICATIONS
                ) != PackageManager.PERMISSION_GRANTED
            ) {
                return
            }

            runOnUiThread {
                val tapIntent = Intent(this@MainActivity, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra(EXTRA_OPEN_QUEUE, true)
                }
                val pending = PendingIntent.getActivity(
                    this@MainActivity,
                    chatNotifCounter,
                    tapIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )

                val title = if (roomName.isNotBlank()) "Song suggested · $roomName" else "Song suggested"
                val body = "$sender suggested: $songTitle"
                val notification = NotificationCompat.Builder(this@MainActivity, CHAT_CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_music_note)
                    .setColor(Color.parseColor("#F97316"))
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setAutoCancel(true)
                    .setContentIntent(pending)
                    .build()

                val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                nm.notify(chatNotifCounter++, notification)
            }
        }
    }
}
