package org.gorakudo.entei

import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import android.view.View
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat

class MainActivity : TauriActivity() {
  // Entei base dark color (#0A0A0C). Used for window / webview / system-bar backgrounds
  // so a white flash never appears on launch or page transitions, and status bar text
  // stays white (visible) on top of the dark background.
  private val enteiBackground: Int = Color.rgb(0x0A, 0x0A, 0x0C)

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    // Draw behind the system bars so the insets listener below is the single source of
    // padding on every OS version (Android 11–17). Background + white system-bar icons
    // are set below, so the status bar renders dark with white clock / icons.
    WindowCompat.setDecorFitsSystemWindows(window, false)

    // Dark window background: no white flash before the WebView paints.
    window.setBackgroundDrawable(ColorDrawable(enteiBackground))

    // Dark system bars so the clock / status icons render white on the dark background.
    @Suppress("DEPRECATION")
    window.statusBarColor = enteiBackground
    @Suppress("DEPRECATION")
    window.navigationBarColor = enteiBackground

    WindowInsetsControllerCompat(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }

    // Single source of padding on all OS versions (Android 15/16/17 enforce edge-to-edge
    // for targetSdk >= 35, where setDecorFitsSystemWindows(true) is ignored). Padding the
    // content view by systemBars + displayCutout keeps the app below the status bar /
    // camera cut-out, and including the IME keeps inputs visible when the keyboard opens.
    // Fullscreen playback (system bars hidden) naturally collapses the top inset to 0.
    val contentView = findViewById<View>(android.R.id.content)
    contentView?.let { root ->
      root.setBackgroundColor(enteiBackground)
      ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
        val bars = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
        )
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
        view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
        WindowInsetsCompat.CONSUMED
      }
      ViewCompat.requestApplyInsets(root)
    }

    // デバイスが対応している最高リフレッシュレート（60Hz / 75Hz / 90Hz / 120Hz）を要求し、FPS全開で駆動
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        val currentDisplay = display
        val maxMode = currentDisplay?.supportedModes?.maxByOrNull { it.refreshRate }
        if (maxMode != null) {
          val params = window.attributes
          params.preferredDisplayModeId = maxMode.modeId
          window.attributes = params
        }
      } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val params = window.attributes
        params.preferredRefreshRate = 120f
        window.attributes = params
      }
    } catch (_: Throwable) {}
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    // Match the WebView background to the Entei dark color so no white frame is visible
    // while content loads or during transparent-WebView transitions.
    webView.setBackgroundColor(enteiBackground)
  }
}
