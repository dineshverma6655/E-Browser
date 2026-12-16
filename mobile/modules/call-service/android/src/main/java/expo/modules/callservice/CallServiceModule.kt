package expo.modules.callservice

import android.content.Intent
import androidx.core.content.ContextCompat
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class CallServiceModule : Module() {
  private val context
    get() = requireNotNull(appContext.reactContext)

  override fun definition() = ModuleDefinition {
    Name("CallService")

    // Call ONLY while the app is in front (API 34+: starting a microphone/camera foreground service from the background
    // throws, even when the permissions are granted).
    AsyncFunction("start") { title: String, text: String, video: Boolean ->
      val intent = Intent(context, CallForegroundService::class.java).apply {
        putExtra(CallForegroundService.EXTRA_TITLE, title)
        putExtra(CallForegroundService.EXTRA_TEXT, text)
        putExtra(CallForegroundService.EXTRA_VIDEO, video)
      }
      ContextCompat.startForegroundService(context, intent)
    }

    AsyncFunction("stop") {
      context.stopService(Intent(context, CallForegroundService::class.java))
    }

    Function("isActivityAvailable") { appContext.currentActivity != null }
  }
}
