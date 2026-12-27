package dev.dropsite.dropsite_mobile

import android.content.Intent
import android.net.Uri
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterActivity() {
    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        // Opens or shares a site's address. Only web addresses are accepted.
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dropsite/links")
            .setMethodCallHandler { call, result ->
                val url = (call.arguments as? String)?.let(Uri::parse)
                if (url == null || (url.scheme != "https" && url.scheme != "http")) {
                    result.error("bad_url", "Not a web address", null)
                    return@setMethodCallHandler
                }
                val intent =
                    when (call.method) {
                        "open" -> Intent(Intent.ACTION_VIEW, url)
                        "share" ->
                            Intent.createChooser(
                                Intent(Intent.ACTION_SEND)
                                    .setType("text/plain")
                                    .putExtra(Intent.EXTRA_TEXT, url.toString()),
                                null,
                            )
                        else -> {
                            result.notImplemented()
                            return@setMethodCallHandler
                        }
                    }
                try {
                    startActivity(intent)
                    result.success(null)
                } catch (e: android.content.ActivityNotFoundException) {
                    result.error("no_app", "No app can do that", null)
                }
            }
    }
}
