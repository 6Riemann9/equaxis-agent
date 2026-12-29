package dev.equaxis.equaxis_mobile

import android.app.Activity
import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.speech.RecognizerIntent
import android.util.Base64
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import org.json.JSONObject
import java.security.SecureRandom
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

class MainActivity : FlutterActivity() {
    private var platformChannel: MethodChannel? = null
    private var pendingInitialShare: Map<String, Any>? = null
    private var pendingVoiceResult: MethodChannel.Result? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        extractIncomingPayload(intent)?.let { pendingInitialShare = it }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val payload = extractIncomingPayload(intent) ?: return
        val channel = platformChannel
        if (channel != null) {
            channel.invokeMethod("onSharedPayload", payload)
        } else {
            pendingInitialShare = payload
        }
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        val channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL_NAME)
        platformChannel = channel
        channel.setMethodCallHandler { call, result ->
            handleMethodCall(call, result)
        }
    }

    private fun handleMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "scheduleLocalAlarm" -> handleScheduleLocalAlarm(call, result)
            "cancelLocalAlarm" -> handleCancelLocalAlarm(call, result)
            "takeInitialShare" -> {
                val payload = pendingInitialShare
                pendingInitialShare = null
                result.success(payload)
            }
            "startVoiceInput" -> handleStartVoiceInput(call, result)
            "encryptPersonalEnvelope" -> handleEncryptEnvelope(call, result)
            "decryptPersonalEnvelope" -> handleDecryptEnvelope(call, result)
            "launchAppHandoff" -> handleLaunchAppHandoff(call, result)
            else -> result.notImplemented()
        }
    }

    private fun handleScheduleLocalAlarm(call: MethodCall, result: MethodChannel.Result) {
        val id = call.argument<String>("id")?.trim().orEmpty()
        val title = call.argument<String>("title")?.trim().orEmpty()
        val body = call.argument<String>("body")?.trim().orEmpty()
        val triggerAtMs = call.argument<Number>("triggerAtMs")?.toLong() ?: 0L
        if (id.isEmpty() || triggerAtMs <= 0L) {
            result.success(mapOf("ok" to false, "exact" to false, "error" to "invalid_alarm_args"))
            return
        }

        val alarmManager = getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (alarmManager == null) {
            result.success(mapOf("ok" to false, "exact" to false, "error" to "alarm_manager_unavailable"))
            return
        }

        val intent = Intent(this, ReminderAlarmReceiver::class.java).apply {
            putExtra(ReminderAlarmReceiver.EXTRA_REMINDER_ID, id)
            putExtra(ReminderAlarmReceiver.EXTRA_TITLE, title.ifEmpty { "Equaxis 个人提醒" })
            putExtra(ReminderAlarmReceiver.EXTRA_BODY, body)
        }
        val pi = PendingIntent.getBroadcast(
            this,
            alarmRequestCode(id),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        var usedExact = false
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (alarmManager.canScheduleExactAlarms()) {
                    alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi)
                    usedExact = true
                } else {
                    alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi)
                }
            } else {
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi)
                usedExact = true
            }
            result.success(mapOf("ok" to true, "exact" to usedExact))
        } catch (_: SecurityException) {
            // 精确闹钟权限受限时回退至 Doze 兼容闹钟，保证不崩溃
            alarmManager.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMs, pi)
            result.success(mapOf("ok" to true, "exact" to false))
        } catch (err: Exception) {
            result.success(mapOf("ok" to false, "exact" to false, "error" to (err.message ?: "alarm_failed")))
        }
    }

    private fun handleCancelLocalAlarm(call: MethodCall, result: MethodChannel.Result) {
        val id = call.argument<String>("id")?.trim().orEmpty()
        if (id.isEmpty()) {
            result.success(false)
            return
        }
        val alarmManager = getSystemService(Context.ALARM_SERVICE) as? AlarmManager
        if (alarmManager == null) {
            result.success(false)
            return
        }
        val intent = Intent(this, ReminderAlarmReceiver::class.java)
        val pi = PendingIntent.getBroadcast(
            this,
            alarmRequestCode(id),
            intent,
            PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE
        )
        if (pi != null) {
            alarmManager.cancel(pi)
            pi.cancel()
        }
        result.success(true)
    }

    private fun handleStartVoiceInput(call: MethodCall, result: MethodChannel.Result) {
        if (pendingVoiceResult != null) {
            result.success(mapOf("ok" to false, "code" to "busy", "error" to "语音识别正在进行中"))
            return
        }
        val prompt = call.argument<String>("prompt")?.trim().orEmpty().ifEmpty { "请说出待办、提醒或问题" }
        val speechIntent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PROMPT, prompt)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
        }
        if (speechIntent.resolveActivity(packageManager) == null) {
            result.success(mapOf("ok" to false, "code" to "speech_unavailable", "error" to "系统未安装语音识别服务"))
            return
        }
        pendingVoiceResult = result
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(speechIntent, REQ_VOICE_INPUT)
        } catch (err: Exception) {
            pendingVoiceResult = null
            result.success(mapOf("ok" to false, "code" to "launch_failed", "error" to (err.message ?: "无法启动语音输入")))
        }
    }

    @Deprecated("Overrides FlutterActivity onActivityResult for RecognizerIntent")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_VOICE_INPUT) {
            val callback = pendingVoiceResult
            pendingVoiceResult = null
            if (callback != null) {
                if (resultCode == Activity.RESULT_OK) {
                    val matches = data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
                    val transcript = matches?.firstOrNull()?.trim().orEmpty()
                    if (transcript.isNotEmpty()) {
                        callback.success(mapOf("ok" to true, "transcript" to transcript))
                    } else {
                        callback.success(mapOf("ok" to false, "code" to "empty", "error" to "未识别到语音内容"))
                    }
                } else {
                    callback.success(mapOf("ok" to false, "code" to "cancelled", "error" to "已取消语音输入"))
                }
            }
            return
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    private fun handleEncryptEnvelope(call: MethodCall, result: MethodChannel.Result) {
        try {
            val payloadJson = call.argument<String>("payloadJson").orEmpty()
            val keyB64 = call.argument<String>("keyB64")?.trim().orEmpty()
            val keyId = call.argument<String>("keyId")?.trim().orEmpty()
            val rev = call.argument<Number>("rev")?.toInt() ?: 0
            val keyBytes = Base64.decode(keyB64, Base64.DEFAULT)
            if (keyBytes.size != 32 || keyId.isEmpty()) {
                result.error("INVALID_KEY", "AES-256-GCM 同步密钥必须为 32 字节且包含 keyId", null)
                return
            }
            val iv = ByteArray(12).also { SecureRandom().nextBytes(it) }
            val aad = "equaxis:personal:v1:$keyId:$rev".toByteArray(Charsets.UTF_8)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
            cipher.updateAAD(aad)
            val sealed = cipher.doFinal(payloadJson.toByteArray(Charsets.UTF_8))
            if (sealed.size < 16) {
                result.error("ENCRYPT_FAILED", "AES-GCM 输出长度异常", null)
                return
            }
            val ciphertext = sealed.copyOfRange(0, sealed.size - 16)
            val tag = sealed.copyOfRange(sealed.size - 16, sealed.size)
            val isoFmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
                timeZone = TimeZone.getTimeZone("UTC")
            }
            val updatedAt = isoFmt.format(Date())
            result.success(
                mapOf(
                    "version" to 1,
                    "alg" to "AES-256-GCM",
                    "keyId" to keyId,
                    "ivB64" to Base64.encodeToString(iv, Base64.NO_WRAP),
                    "tagB64" to Base64.encodeToString(tag, Base64.NO_WRAP),
                    "ciphertextB64" to Base64.encodeToString(ciphertext, Base64.NO_WRAP),
                    "rev" to rev,
                    "updatedAt" to updatedAt
                )
            )
        } catch (err: Exception) {
            result.error("ENCRYPT_FAILED", err.message ?: "个人信封加密失败", null)
        }
    }

    private fun handleDecryptEnvelope(call: MethodCall, result: MethodChannel.Result) {
        try {
            val envelopeJson = call.argument<String>("envelopeJson").orEmpty()
            val keyB64 = call.argument<String>("keyB64")?.trim().orEmpty()
            val keyBytes = Base64.decode(keyB64, Base64.DEFAULT)
            if (keyBytes.size != 32) {
                result.error("INVALID_KEY", "AES-256-GCM 同步密钥必须为 32 字节", null)
                return
            }
            val env = JSONObject(envelopeJson)
            val keyId = env.optString("keyId", "").trim()
            val rev = env.optInt("rev", 0)
            val iv = Base64.decode(env.optString("ivB64", ""), Base64.DEFAULT)
            val tag = Base64.decode(env.optString("tagB64", ""), Base64.DEFAULT)
            val ciphertext = Base64.decode(env.optString("ciphertextB64", ""), Base64.DEFAULT)
            if (keyId.isEmpty() || iv.size != 12 || tag.size != 16) {
                result.error("INVALID_ENVELOPE", "个人加密信封结构校验失败", null)
                return
            }
            val combined = ByteArray(ciphertext.size + tag.size)
            System.arraycopy(ciphertext, 0, combined, 0, ciphertext.size)
            System.arraycopy(tag, 0, combined, ciphertext.size, tag.size)
            val aad = "equaxis:personal:v1:$keyId:$rev".toByteArray(Charsets.UTF_8)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(keyBytes, "AES"), GCMParameterSpec(128, iv))
            cipher.updateAAD(aad)
            val plaintext = cipher.doFinal(combined).toString(Charsets.UTF_8)
            result.success(plaintext)
        } catch (err: Exception) {
            result.error("DECRYPT_FAILED", err.message ?: "个人信封解密失败", null)
        }
    }

    private fun handleLaunchAppHandoff(call: MethodCall, result: MethodChannel.Result) {
        val deepLink = call.argument<String>("deepLink")?.trim().orEmpty()
        val webUrl = call.argument<String>("webUrl")?.trim().orEmpty()
        val parsedDeep = Uri.parse(deepLink)
        val deepScheme = parsedDeep.scheme?.lowercase().orEmpty()
        if (deepLink.isEmpty() || !ALLOWED_HANDOFF_SCHEMES.contains(deepScheme)) {
            result.success(mapOf("ok" to false, "error" to "disallowed_handoff_scheme"))
            return
        }
        try {
            val deepIntent = Intent(Intent.ACTION_VIEW, parsedDeep).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            startActivity(deepIntent)
            result.success(mapOf("ok" to true, "launched" to "app", "uri" to deepLink))
            return
        } catch (_: Exception) {
            // App 未安装时安全回退至 HTTPS 网页链接（拒绝非 https 回退）
        }
        if (webUrl.startsWith("https://", ignoreCase = true)) {
            try {
                val webIntent = Intent(Intent.ACTION_VIEW, Uri.parse(webUrl)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                startActivity(webIntent)
                result.success(mapOf("ok" to true, "launched" to "web", "uri" to webUrl))
                return
            } catch (err: Exception) {
                result.success(mapOf("ok" to false, "error" to (err.message ?: "handoff_launch_failed")))
                return
            }
        }
        result.success(mapOf("ok" to false, "error" to "app_not_installed"))
    }

    private fun extractIncomingPayload(incoming: Intent?): Map<String, Any>? {
        if (incoming == null) return null
        val action = incoming.action ?: return null
        if (action == Intent.ACTION_SEND) {
            val mimeType = incoming.type?.trim().orEmpty().ifEmpty { "text/plain" }
            val text = incoming.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
            val subject = incoming.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
            @Suppress("DEPRECATION")
            val streamUri = incoming.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)?.toString().orEmpty()
            if (text.isEmpty() && subject.isEmpty() && streamUri.isEmpty()) return null
            return mapOf(
                "kind" to "share",
                "mimeType" to mimeType,
                "subject" to subject,
                "text" to text,
                "uri" to streamUri
            )
        }
        if (action == Intent.ACTION_VIEW) {
            val uri = incoming.data ?: return null
            if (!uri.scheme.equals("equaxis", ignoreCase = true)) return null
            return mapOf(
                "kind" to "deep_link",
                "mimeType" to "text/uri-list",
                "subject" to (uri.host ?: "equaxis"),
                "text" to uri.toString(),
                "uri" to uri.toString()
            )
        }
        return null
    }

    private fun alarmRequestCode(id: String): Int {
        val positive = id.hashCode() and 0x7fffffff
        return if (positive == 0) 1001 else positive
    }

    companion object {
        private const val CHANNEL_NAME = "dev.equaxis.pa/platform"
        private const val REQ_VOICE_INPUT = 4107
        private val ALLOWED_HANDOFF_SCHEMES = setOf(
            "imeituan", "dianping", "eleme", "androidamap", "iosamap", "baidumap",
            "diditaxi", "taobao", "openapp.jdmobile", "pinduoduo", "ctrip",
            "xhsdiscover", "bilibili", "orpheus", "weread", "alipays", "weixin",
            "feishu", "dingtalk", "uber", "spotify", "https"
        )
    }
}
