package dev.equaxis.equaxis_mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build

/**
 * 接收 AlarmManager 触发的本地个人提醒广播，在手机锁屏或电脑休眠时独立弹出高优先级系统通知。
 */
class ReminderAlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val reminderId = intent.getStringExtra(EXTRA_REMINDER_ID)?.trim().orEmpty()
        val title = intent.getStringExtra(EXTRA_TITLE)?.trim().orEmpty().ifEmpty { "Equaxis 个人提醒" }
        val body = intent.getStringExtra(EXTRA_BODY)?.trim().orEmpty().ifEmpty { "已到达预定提醒时间" }

        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Equaxis 个人提醒",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "已同步至本机的个人待办与定时提醒通知"
                enableVibration(true)
            }
            manager.createNotificationChannel(channel)
        }

        val launchIntent = Intent(context, MainActivity::class.java).apply {
            action = Intent.ACTION_VIEW
            data = Uri.parse("equaxis://reminder/${Uri.encode(reminderId.ifEmpty { "due" })}")
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
        }

        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val requestCode = (reminderId.hashCode() and 0x7fffffff).let { if (it == 0) 1001 else it }
        val contentIntent = PendingIntent.getActivity(context, requestCode, launchIntent, piFlags)

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(context, CHANNEL_ID)
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(context)
        }

        val smallIcon = if (context.applicationInfo.icon != 0) {
            context.applicationInfo.icon
        } else {
            android.R.drawable.ic_popup_reminder
        }

        val notification = builder
            .setSmallIcon(smallIcon)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(contentIntent)
            .build()

        try {
            manager.notify(requestCode, notification)
        } catch (_: SecurityException) {
            // Android 13+ 未授予 POST_NOTIFICATIONS 时安全忽略，避免后台广播崩溃
        }
    }

    companion object {
        const val CHANNEL_ID = "equaxis_pa_reminders"
        const val EXTRA_REMINDER_ID = "equaxis.extra.REMINDER_ID"
        const val EXTRA_TITLE = "equaxis.extra.TITLE"
        const val EXTRA_BODY = "equaxis.extra.BODY"
    }
}
