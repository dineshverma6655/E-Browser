package expo.modules.callservice

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Keeps the microphone (and camera) usable while a call continues in the background. Android 14+ stops capture for
 * apps without a typed foreground service. The notification is deliberately plain ("E-Browser · Running in the
 * background") so nothing about the hidden chat shows on the lock screen.
 */
class CallForegroundService : Service() {
  companion object {
    const val CHANNEL_ID = "background"
    const val NOTIFICATION_ID = 1001 // must not be 0
    const val EXTRA_TITLE = "title"
    const val EXTRA_TEXT = "text"
    const val EXTRA_VIDEO = "video"
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val video = intent?.getBooleanExtra(EXTRA_VIDEO, false) ?: false
    val micOk = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
    val camOk = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
    if (!micOk) {
      stopSelf()
      return START_NOT_STICKY
    }

    createChannel()
    val launch = packageManager.getLaunchIntentForPackage(packageName)?.apply {
      addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
    }
    val contentIntent = launch?.let { PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE) }
    val builder = NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(R.drawable.ic_call_notification)
      .setContentTitle(intent?.getStringExtra(EXTRA_TITLE) ?: "E-Browser")
      .setContentText(intent?.getStringExtra(EXTRA_TEXT) ?: "Running in the background")
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .setVisibility(NotificationCompat.VISIBILITY_SECRET)
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
    if (contentIntent != null) builder.setContentIntent(contentIntent)
    val notification = builder.build()

    var type = 0
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      type = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      if (video && camOk) type = type or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
    }
    try {
      ServiceCompat.startForeground(this, NOTIFICATION_ID, notification, type)
    } catch (e: Exception) {
      // Started from the background (API 34+ SecurityException / API 31+ ForegroundServiceStartNotAllowedException),
      // or a type is not declared: the call still runs while the app stays in front.
      stopSelf()
      return START_NOT_STICKY
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    try {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
    } catch (_: Exception) {
    }
    super.onDestroy()
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL_ID, "Background activity", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Shown while E-Browser keeps working in the background"
        setShowBadge(false)
      }
      getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
    }
  }
}
