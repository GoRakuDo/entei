package org.gorakudo.entei

import android.annotation.SuppressLint
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlin.math.ceil

class MainActivity : TauriActivity() {
  // Entei base dark color (#0A0A0C). Used for window / webview backgrounds so a white
  // flash never appears on launch or page transitions. System bars are fully transparent
  // (see below) so the starfield / scrolling content shows through behind them.
  private val enteiBackground: Int = Color.rgb(0x0A, 0x0A, 0x0C)

  // Live safe-area insets in CSS px, published to the WebView via the InsetsBridge and a
  // --entei-safe-top / --entei-safe-bottom custom property. Android WebView does not always
  // expose env(safe-area-inset-top), so we bridge the native value directly.
  @Volatile
  private var safeTopCssPx: Int = 0

  @Volatile
  private var safeBottomCssPx: Int = 0

  private var activeWebView: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    // Draw behind the system bars so the insets listener below is the single source of
    // padding on every OS version (Android 11–17). The bars themselves are transparent, so
    // the WebView (extended to y = 0 below) shows the starfield / content behind them.
    WindowCompat.setDecorFitsSystemWindows(window, false)

    // Allow drawing into the display cutout (camera hole) area on the short edges, so hiding
    // the status bar no longer leaves a black cutout band pushing the video down.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      window.attributes = window.attributes.apply {
        layoutInDisplayCutoutMode =
          WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
      }
    }

    // Dark window background: no white flash before the WebView paints.
    window.setBackgroundDrawable(ColorDrawable(enteiBackground))

    // Fully transparent system bars: the status / navigation bar no longer paints an opaque
    // black band, so scrolled cards and the starfield background show through behind them.
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION")
    window.navigationBarColor = Color.TRANSPARENT

    // Stop the OS from laying a semi-transparent contrast scrim over the transparent bars.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isStatusBarContrastEnforced = false
      window.isNavigationBarContrastEnforced = false
    }

    // Keep clock / status icons white on the transparent bars for legibility over the
    // dark starfield and over scrolled content.
    WindowInsetsControllerCompat(window, window.decorView).apply {
      isAppearanceLightStatusBars = false
      isAppearanceLightNavigationBars = false
    }

    // Single source of padding on all OS versions (Android 15/16/17 enforce edge-to-edge
    // for targetSdk >= 35, where setDecorFitsSystemWindows(true) is ignored). The WebView is
    // extended to the very top (top = 0) so content scrolls behind the transparent status
    // bar; only the left / right (landscape camera cut-outs) and the IME (keyboard) insets
    // are applied as padding. Fullscreen playback (system bars hidden) collapses to no insets.
    val contentView = findViewById<View>(android.R.id.content)
    contentView?.let { root ->
      // Keep android.R.id.content transparent: the window background (set above) already
      // provides the dark base, and the native mpv SurfaceView (added at index 0, directly
      // behind the WebView) must show through. An opaque background here would paint over
      // the native picture and black out playback.
      root.setBackgroundColor(Color.TRANSPARENT)
      ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
        val bars = insets.getInsets(
          WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
        )
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime())

        val density = resources.displayMetrics.density
        val topCssPx = ceil(bars.top / density).toInt()
        // CSS var --entei-safe-bottom = system bottom bar (nav / gesture bar) only.
        // The keyboard physically pushes the view via setPadding below; it must NOT
        // leak into the CSS safe-area variable.
        val safeBottom = bars.bottom
        val keyboardPaddingBottom = if (ime.bottom > bars.bottom) ime.bottom else 0
        val bottomCssPx = ceil(safeBottom / density).toInt()

        safeTopCssPx = topCssPx
        safeBottomCssPx = bottomCssPx

        // top = 0 extends the WebView under the transparent status bar. The bottom padding
        // is only non-zero while the soft keyboard is open, so it protects the input field.
        view.setPadding(bars.left, 0, bars.right, keyboardPaddingBottom)

        publishSafeAreaInsets()
        // We forward exact insets to the web layer via __ENTEI_ANDROID_INSETS__ /
        // evaluateJavascript, so returning CONSUMED prevents WebView from applying a
        // second, duplicated env() inset on top of ours.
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

  @SuppressLint("JavascriptInterface")
  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    // Transparent WebView background: the native mpv SurfaceView (added by
    // tauri-plugin-mpv at index 0 of the content view, directly BEHIND this
    // WebView) shows through exactly where the player's HTML media frame paints
    // nothing. An opaque background here would hide the native picture and
    // black out HEVC 10-bit / TrueHD / DTS playback. The page's own HTML/CSS
    // still paints every opaque surface (home, tracker, settings), so the app
    // never looks see-through — only the player's transparent video frame
    // becomes a window onto the native renderer.
    webView.setBackgroundColor(Color.TRANSPARENT)
    // At onWebViewCreate the WebView is not yet attached (webView.parent == null), so the
    // parent walk would be a no-op. Post it so it runs after attach, when the intermediate
    // containers between the WebView and android.R.id.content actually exist.
    webView.post { clearBackgroundsAboveWebView(webView) }

    activeWebView = webView
    webView.addJavascriptInterface(InsetsBridge(), "__ENTEI_ANDROID_INSETS__")
    // Push the current insets in case they were resolved before the WebView existed.
    publishSafeAreaInsets()
  }

  /**
   * Walk from the WebView up to (but excluding) android.R.id.content and force every
   * intermediate container's background transparent, so nothing opaque paints over the
   * native mpv SurfaceView that sits behind the WebView. android.R.id.content itself is
   * already transparent (see onCreate); the window background supplies the dark base.
   */
  private fun clearBackgroundsAboveWebView(webView: WebView) {
    val contentId = android.R.id.content
    var parent = webView.parent as? View
    while (parent != null && parent.id != contentId) {
      parent.setBackgroundColor(Color.TRANSPARENT)
      parent = parent.parent as? View
    }
  }

  /** Push the latest safe-area insets into the WebView as CSS custom properties. */
  private fun publishSafeAreaInsets() {
    val webView = activeWebView ?: return
    val js = buildString {
      if (safeTopCssPx > 0) {
        append("document.documentElement.style.setProperty('--entei-safe-top','${safeTopCssPx}px');")
      } else {
        append("document.documentElement.style.removeProperty('--entei-safe-top');")
      }
      if (safeBottomCssPx > 0) {
        append("document.documentElement.style.setProperty('--entei-safe-bottom','${safeBottomCssPx}px');")
      } else {
        append("document.documentElement.style.removeProperty('--entei-safe-bottom');")
      }
    }
    webView.post { webView.evaluateJavascript(js, null) }
  }

  /** Bridges native safe-area insets (CSS px) into the WebView. */
  private inner class InsetsBridge {
    @JavascriptInterface
    fun getTopPx(): Int = safeTopCssPx

    @JavascriptInterface
    fun getBottomPx(): Int = safeBottomCssPx
  }
}
