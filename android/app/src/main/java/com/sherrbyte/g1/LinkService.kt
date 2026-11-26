package com.sherrbyte.g1

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/**
 * G1 on Telegram, hand in hand with this phone: checks for jobs sent from Telegram ("Papa ko call karo")
 * and shows each as a notification. Tapping it opens G1, which does it (payments and messages still ask
 * yes/no) and reports back to Telegram. While G1 is on screen the app checks by itself, so this pauses.
 */
class LinkService : Service() {
    private val handler = Handler(Looper.getMainLooper())
    private var paused = false
    private val tick = object : Runnable {
        override fun run() {
            if (!paused) check()
            handler.postDelayed(this, EVERY_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel(CH_LINK, "G1 on Telegram", NotificationManager.IMPORTANCE_MIN))
        nm.createNotificationChannel(NotificationChannel(CH_JOB, "Tasks from Telegram", NotificationManager.IMPORTANCE_HIGH))
        val open = PendingIntent.getActivity(this, 10, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val n = Notification.Builder(this, CH_LINK)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("G1 is linked to Telegram")
            .setContentText("Tasks you send G1 on Telegram show up here.")
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        try {
            if (Build.VERSION.SDK_INT >= 34) startForeground(ID_LINK, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
            else startForeground(ID_LINK, n)
        } catch (e: Exception) {
            Log.w(TAG, "cannot run in the background now", e)
            stopSelf()
            return
        }
        handler.post(tick)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_PAUSE -> paused = true
            ACTION_RESUME -> { paused = false; handler.removeCallbacks(tick); handler.post(tick) }
        }
        if (device(this).isEmpty()) stopSelf()
        return START_STICKY
    }

    private fun check() {
        val dev = device(this)
        if (dev.isEmpty()) return stopSelf()
        thread(name = "g1-link") {
            try {
                val c = URL(BuildConfig.G1_URL.trimEnd('/') + "/api/phone").openConnection() as HttpURLConnection
                c.setRequestProperty("x-g1-device", dev)
                c.connectTimeout = 10_000
                c.readTimeout = 15_000
                if (c.responseCode != 200) return@thread
                val jobs = JSONObject(c.inputStream.use { it.readBytes() }.toString(Charsets.UTF_8)).optJSONArray("jobs") ?: return@thread
                if (jobs.length() == 0) return@thread
                val all = pending(this)
                for (i in 0 until jobs.length()) all.put(jobs.getJSONObject(i))
                prefs(this).edit().putString("linkJobs", all.toString()).apply()
                for (i in 0 until jobs.length()) notifyJob(jobs.getJSONObject(i))
            } catch (e: Exception) {
                Log.w(TAG, "check failed", e) // offline: try again next time
            }
        }
    }

    private fun notifyJob(job: JSONObject) {
        val open = Intent(this, MainActivity::class.java)
            .putExtra(MainActivity.EXTRA_JOBS, true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pi = PendingIntent.getActivity(this, job.optString("id").hashCode(), open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val n = Notification.Builder(this, CH_JOB)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("G1 · from Telegram")
            .setContentText(describe(job) + " · tap to do it")
            .setContentIntent(pi)
            .setAutoCancel(true)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .build()
        getSystemService(NotificationManager::class.java).notify(job.optString("id").hashCode(), n)
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        super.onDestroy()
    }

    companion object {
        private const val TAG = "G1Link"
        const val ACTION_PAUSE = "g1.link.PAUSE"
        const val ACTION_RESUME = "g1.link.RESUME"
        private const val CH_LINK = "g1-link"
        private const val CH_JOB = "g1-link-jobs"
        private const val ID_LINK = 9
        private const val EVERY_MS = 30_000L

        private fun prefs(c: Context) = c.getSharedPreferences("g1", Context.MODE_PRIVATE)
        fun device(c: Context): String = prefs(c).getString("linkDevice", "") ?: ""
        fun setDevice(c: Context, device: String) = prefs(c).edit().putString("linkDevice", device).apply()

        /** Jobs collected while G1 was closed, waiting for the app to do them. */
        fun pending(c: Context): JSONArray = try { JSONArray(prefs(c).getString("linkJobs", "[]")) } catch (e: Exception) { JSONArray() }
        fun takePending(c: Context): String {
            val all = pending(c).toString()
            prefs(c).edit().putString("linkJobs", "[]").apply()
            return all
        }

        fun describe(job: JSONObject): String {
            val a = job.optJSONObject("args") ?: JSONObject()
            val who = a.optString("name", a.optString("to", a.optString("contact", "")))
            return when (job.optString("skill")) {
                "call_contact" -> "Call $who"
                "pay_upi" -> "Pay ₹${a.optString("amount")} to $who"
                "send_message" -> "Message $who"
                "set_timer" -> "Timer"
                "play_media" -> "Play ${a.optString("query")}"
                "open_website" -> "Open ${a.optString("site")}"
                "navigate" -> "Directions to ${a.optString("place", a.optString("destination"))}"
                else -> job.optString("skill")
            }.trim()
        }

        fun send(c: Context, action: String? = null) {
            if (device(c).isEmpty()) return
            try {
                val i = Intent(c, LinkService::class.java).setAction(action)
                if (action == null) c.startForegroundService(i) else c.startService(i)
            } catch (e: Exception) {
                Log.w(TAG, "link service not started", e)
            }
        }
    }
}
