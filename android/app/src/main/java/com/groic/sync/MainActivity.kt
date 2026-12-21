package com.groic.sync

import android.Manifest
import android.annotation.SuppressLint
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
import androidx.core.content.ContextCompat
import org.json.JSONObject

class MainActivity : AppCompatActivity() {

    companion object {
        private const val PREFS_NAME = "groic_prefs"
        private const val KEY_SERVER_URL = "server_url"
        private const val REQ_POST_NOTIFICATIONS = 1001
    }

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

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#0D0D10"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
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
            settings.cacheMode = WebSettings.LOAD_DEFAULT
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
                } else if (webView.canGoBack()) {
                    webView.goBack()
                } else {
                    // Move task to back instead of killing background playback
                    moveTaskToBack(true)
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
        val savedUrl = getConfiguredServerUrl()
        if (savedUrl.isNotBlank()) {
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
    }
}
