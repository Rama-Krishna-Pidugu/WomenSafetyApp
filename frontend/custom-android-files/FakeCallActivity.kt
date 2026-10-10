package com.nameisrk.aegiswomensafety

import android.app.Activity
import android.app.KeyguardManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.animation.ObjectAnimator
import android.animation.PropertyValuesHolder
import android.animation.ValueAnimator
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.MediaPlayer
import android.media.ToneGenerator
import android.media.Ringtone
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat

class FakeCallActivity : Activity() {

    companion object {
        private const val TAG = "FakeCallActivity"
        const val EXTRA_CALLER_NAME = "extra_caller_name"
        const val EXTRA_PHONE_NUMBER = "extra_phone_number"
        const val EXTRA_RINGTONE = "extra_ringtone"
        const val EXTRA_VIBRATE = "extra_vibrate"
        const val EXTRA_AUTO_PLAY_VOICE = "extra_auto_play_voice"
        private const val VOICE_GAP_MS = 2500L

        /** Maps the caller name to one of the bundled voice clips (res/raw/fc_voice_<preset>.wav). */
        fun presetFor(callerName: String): String {
            val n = callerName.lowercase()
            return when {
                Regex("mom|mother|mummy|amma|mama").containsMatchIn(n) -> "mom"
                Regex("dad|father|papa|nanna|daddy").containsMatchIn(n) -> "dad"
                Regex("police|officer|cop|112").containsMatchIn(n) -> "police"
                Regex("boss|manager|sir|madam").containsMatchIn(n) -> "boss"
                else -> "friend"
            }
        }
        private const val CHANNEL_ID = "fake_call_channel_v2"
        private const val NOTIFICATION_ID = 4402

        fun buildIntent(
            context: Context,
            callerName: String,
            phoneNumber: String,
            ringtone: String,
            vibrate: Boolean,
            autoPlayVoice: Boolean = true
        ): Intent = Intent(context, FakeCallActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra(EXTRA_CALLER_NAME, callerName)
            putExtra(EXTRA_PHONE_NUMBER, phoneNumber)
            putExtra(EXTRA_RINGTONE, ringtone)
            putExtra(EXTRA_VIBRATE, vibrate)
            putExtra(EXTRA_AUTO_PLAY_VOICE, autoPlayVoice)
        }

        /** Builds the call intent from the settings saved by the Fake Call screen. */
        fun buildIntentFromPrefs(context: Context): Intent {
            val prefs = FakeCallScheduler.getPrefs(context)
            return buildIntent(
                context,
                prefs.getString(FakeCallScheduler.KEY_CALLER_NAME, "Mom") ?: "Mom",
                prefs.getString(FakeCallScheduler.KEY_PHONE_NUMBER, "+91 98765 43210") ?: "+91 98765 43210",
                prefs.getString(FakeCallScheduler.KEY_RINGTONE, "Marimba") ?: "Marimba",
                prefs.getBoolean(FakeCallScheduler.KEY_VIBRATE, true),
                prefs.getBoolean(FakeCallScheduler.KEY_AUTO_PLAY_VOICE, true)
            )
        }

        /**
         * Show the call from the background (alarm / receiver). Android 10+ silently blocks
         * background activity starts without throwing, so a try/catch fallback is not enough:
         * always post the full-screen call notification (works on the lock screen and with the
         * app closed) and also attempt a direct launch for when that is permitted.
         */
        fun start(
            context: Context,
            callerName: String,
            phoneNumber: String,
            ringtone: String,
            vibrate: Boolean,
            autoPlayVoice: Boolean = true
        ) {
            val intent = buildIntent(context, callerName, phoneNumber, ringtone, vibrate, autoPlayVoice)

            postFullScreenNotification(context, intent, callerName)

            try {
                context.startActivity(intent)
            } catch (e: Exception) {
                Log.w(TAG, "[FakeCall] Direct activity start failed (notification already posted): ${e.message}")
            }
        }

        fun cancelNotification(context: Context) {
            (context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager)
                ?.cancel(NOTIFICATION_ID)
        }

        private fun postFullScreenNotification(context: Context, fullScreenIntent: Intent, callerName: String) {
            val notificationManager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
                ?: return

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "Fake Call Alerts",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Incoming Fake Call Notifications"
                    enableLights(true)
                    enableVibration(false)
                    setSound(null, null)
                    lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
                }
                notificationManager.createNotificationChannel(channel)
            }

            val pendingIntent = PendingIntent.getActivity(
                context,
                4402,
                fullScreenIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val builder = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_menu_call)
                .setContentTitle("Incoming Call")
                .setContentText(callerName)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setFullScreenIntent(pendingIntent, true)
                .setContentIntent(pendingIntent)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setAutoCancel(true)

            notificationManager.notify(NOTIFICATION_ID, builder.build())
        }
    }

    private var ringtonePlayer: Ringtone? = null
    private var vibrator: Vibrator? = null
    private var isCallActive = false
    private var callDurationSeconds = 0
    private val handler = Handler(Looper.getMainLooper())
    private var timerRunnable: Runnable? = null

    private var voicePlayer: MediaPlayer? = null
    private var voiceRunnable: Runnable? = null
    private var autoPlayVoice = true
    private var voicePresetName = "friend"
    private var muted = false
    private var speakerOn = false
    private var savedAudioMode: Int? = null
    private var toneGenerator: ToneGenerator? = null
    private lateinit var keypadOverlay: LinearLayout
    private lateinit var txtDialed: TextView

    private var pulseRing: View? = null
    private var pulseAnimator: ObjectAnimator? = null
    private lateinit var txtCallerName: TextView
    private lateinit var txtPhoneNumber: TextView
    private lateinit var txtCallStatus: TextView
    private lateinit var incomingActionsLayout: LinearLayout
    private lateinit var activeActionsLayout: LinearLayout

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Log.d(TAG, "[FakeCall] FakeCallActivity onCreate")
        cancelNotification(applicationContext)

        setupWindowFlags()

        val callerName = intent.getStringExtra(EXTRA_CALLER_NAME) ?: "Mom"
        val phoneNumber = intent.getStringExtra(EXTRA_PHONE_NUMBER) ?: "+91 98765 43210"
        val ringtoneName = intent.getStringExtra(EXTRA_RINGTONE) ?: "Marimba"
        val shouldVibrate = intent.getBooleanExtra(EXTRA_VIBRATE, true)
        autoPlayVoice = intent.getBooleanExtra(EXTRA_AUTO_PLAY_VOICE, true)
        voicePresetName = presetFor(callerName)

        buildUI(callerName, phoneNumber)

        if (shouldVibrate) {
            startVibration()
        }
        startRingtone(ringtoneName)
    }

    private fun setupWindowFlags() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
            val keyguardManager = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
            keyguardManager?.requestDismissKeyguard(this, null)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or
                WindowManager.LayoutParams.FLAG_DISMISS_KEYGUARD or
                WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON or
                WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            )
        }
        window.statusBarColor = Color.parseColor("#111827")
    }

    private fun circle(colorHex: String): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.OVAL
            setColor(Color.parseColor(colorHex))
        }

    private fun label(text: String, sizeSp: Float, colorHex: String, bottomDp: Int = 0): TextView =
        TextView(this).apply {
            this.text = text
            textSize = sizeSp
            setTextColor(Color.parseColor(colorHex))
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { this.bottomMargin = dpToPx(bottomDp) }
        }

    /** Round call button with a caption underneath. */
    private fun roundAction(
        glyph: String,
        caption: String,
        colorHex: String,
        glyphRotation: Float = 0f,
        onClick: (TextView) -> Unit
    ): LinearLayout {
        val column = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }
        val button = TextView(this).apply {
            text = glyph
            textSize = 28f
            gravity = Gravity.CENTER
            rotation = glyphRotation
            setTextColor(Color.WHITE)
            background = circle(colorHex)
            elevation = dpToPx(6).toFloat()
            layoutParams = LinearLayout.LayoutParams(dpToPx(72), dpToPx(72)).apply {
                bottomMargin = dpToPx(10)
            }
            isClickable = true
            setOnClickListener { onClick(this) }
        }
        column.addView(button)
        column.addView(label(caption, 13f, "#CBD5E1"))
        return column
    }

    private fun buildUI(callerName: String, phoneNumber: String) {
        // Subtle top-to-bottom gradient, like a stock dialer's incoming-call screen.
        val rootLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(Color.parseColor("#111827"), Color.parseColor("#1F2A44"))
            )
            setPadding(dpToPx(24), dpToPx(72), dpToPx(24), dpToPx(56))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        // Deliberately generic: a fake call must look real to anyone glancing at the screen.
        rootLayout.addView(label("Incoming call", 14f, "#94A3B8", 40))

        // Avatar with a soft pulsing ring while ringing.
        val avatarSize = dpToPx(120)
        val avatarHolder = FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(dpToPx(180), dpToPx(180)).apply {
                bottomMargin = dpToPx(24)
            }
        }
        pulseRing = View(this).apply {
            background = circle("#33FFFFFF")
            layoutParams = FrameLayout.LayoutParams(avatarSize, avatarSize, Gravity.CENTER)
        }
        avatarHolder.addView(pulseRing)
        val palette = listOf("#6366F1", "#0EA5E9", "#14B8A6", "#F59E0B", "#EC4899", "#8B5CF6")
        val avatarColor = palette[Math.abs(callerName.hashCode()) % palette.size]
        val avatar = TextView(this).apply {
            text = callerName.trim().take(1).uppercase()
            textSize = 48f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            background = circle(avatarColor)
            layoutParams = FrameLayout.LayoutParams(avatarSize, avatarSize, Gravity.CENTER)
        }
        avatarHolder.addView(avatar)
        rootLayout.addView(avatarHolder)
        startPulse()

        txtCallerName = label(callerName, 32f, "#FFFFFF", 6)
        rootLayout.addView(txtCallerName)

        txtPhoneNumber = label(phoneNumber, 16f, "#94A3B8", 10)
        rootLayout.addView(txtPhoneNumber)

        txtCallStatus = label("Mobile", 15f, "#94A3B8")
        rootLayout.addView(txtCallStatus)

        rootLayout.addView(View(this).apply { layoutParams = LinearLayout.LayoutParams(0, 0, 1f) })

        // Ringing: decline / accept
        incomingActionsLayout = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }
        incomingActionsLayout.addView(roundAction("✆", "Decline", "#EF4444", 135f) { endCall() })
        incomingActionsLayout.addView(roundAction("✆", "Accept", "#22C55E") { acceptCall() })
        rootLayout.addView(incomingActionsLayout)

        // In call: mute / keypad / speaker, then end
        activeActionsLayout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }
        val controls = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dpToPx(40) }
        }
        fun toggle(glyph: String, caption: String, onChange: (Boolean) -> Unit) =
            roundAction(glyph, caption, "#334155") { v ->
                val on = v.tag != true
                v.tag = on
                v.background = circle(if (on) "#6366F1" else "#334155")
                onChange(on)
            }
        controls.addView(toggle("🎤", "Mute") { setMuted(it) })
        controls.addView(toggle("⌨", "Keypad") { keypadOverlay.visibility = if (it) View.VISIBLE else View.GONE })
        controls.addView(toggle("🔊", "Speaker") { setSpeaker(it) })
        activeActionsLayout.addView(controls)

        val endRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }
        endRow.addView(roundAction("✆", "End", "#EF4444", 135f) { endCall() })
        activeActionsLayout.addView(endRow)
        rootLayout.addView(activeActionsLayout)

        val frame = FrameLayout(this)
        frame.addView(rootLayout)
        frame.addView(buildKeypad())
        setContentView(frame)
    }

    /** Dial pad shown over the in-call controls; each key plays a real DTMF tone. */
    private fun buildKeypad(): LinearLayout {
        keypadOverlay = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setBackgroundColor(Color.parseColor("#F2111827"))
            setPadding(dpToPx(24), dpToPx(72), dpToPx(24), dpToPx(40))
            visibility = View.GONE
            isClickable = true
            layoutParams = FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        txtDialed = label("", 30f, "#FFFFFF", 24)
        keypadOverlay.addView(txtDialed)
        val keys = listOf("1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "0", "#")
        for (rowKeys in keys.chunked(3)) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = dpToPx(14) }
            }
            for (k in rowKeys) {
                row.addView(TextView(this).apply {
                    text = k
                    textSize = 26f
                    gravity = Gravity.CENTER
                    setTextColor(Color.WHITE)
                    background = circle("#334155")
                    isClickable = true
                    layoutParams = LinearLayout.LayoutParams(0, dpToPx(68), 1f).apply {
                        marginStart = dpToPx(10)
                        marginEnd = dpToPx(10)
                    }
                    setOnClickListener { pressKey(k) }
                })
            }
            keypadOverlay.addView(row)
        }
        keypadOverlay.addView(label("Hide", 16f, "#94A3B8").apply {
            setPadding(dpToPx(24), dpToPx(16), dpToPx(24), dpToPx(16))
            isClickable = true
            setOnClickListener { keypadOverlay.visibility = View.GONE }
        })
        return keypadOverlay
    }

    private fun pressKey(k: String) {
        txtDialed.text = (txtDialed.text.toString() + k).takeLast(18)
        val tone = when (k) {
            "*" -> ToneGenerator.TONE_DTMF_S
            "#" -> ToneGenerator.TONE_DTMF_P
            else -> k[0] - '0'
        }
        try {
            if (toneGenerator == null) toneGenerator = ToneGenerator(AudioManager.STREAM_DTMF, 60)
            toneGenerator?.startTone(tone, 120)
        } catch (e: Exception) {
            Log.w(TAG, "[FakeCall] DTMF tone error: ${e.message}")
        }
    }

    private fun audioManager(): AudioManager? = getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    private fun setMuted(on: Boolean) {
        muted = on
        try {
            if (on) voicePlayer?.pause() else if (isCallActive) voicePlayer?.start()
        } catch (e: Exception) {
            Log.w(TAG, "[FakeCall] Mute error: ${e.message}")
        }
    }

    private fun setSpeaker(on: Boolean) {
        speakerOn = on
        @Suppress("DEPRECATION")
        audioManager()?.isSpeakerphoneOn = on
    }

    /** Plays the caller's clip in earpiece mode and repeats it with a pause until the call ends. */
    private fun startVoice() {
        if (!autoPlayVoice) return
        val resId = resources.getIdentifier("fc_voice_$voicePresetName", "raw", packageName)
        if (resId == 0) {
            Log.w(TAG, "[FakeCall] No bundled voice clip for $voicePresetName")
            return
        }
        try {
            val am = audioManager()
            if (am != null) {
                savedAudioMode = am.mode
                am.mode = AudioManager.MODE_IN_COMMUNICATION
                @Suppress("DEPRECATION")
                am.isSpeakerphoneOn = speakerOn
            }
            val mp = MediaPlayer()
            mp.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build()
            )
            resources.openRawResourceFd(resId).use { afd ->
                mp.setDataSource(afd.fileDescriptor, afd.startOffset, afd.length)
            }
            mp.setOnCompletionListener {
                val again = Runnable {
                    if (isCallActive && !muted) {
                        try { voicePlayer?.start() } catch (e: Exception) { /* released */ }
                    }
                }
                voiceRunnable = again
                handler.postDelayed(again, VOICE_GAP_MS)
            }
            mp.prepare()
            voicePlayer = mp
            if (!muted) mp.start()
        } catch (e: Exception) {
            Log.e(TAG, "[FakeCall] Voice playback error: ${e.message}")
            stopVoice()
        }
    }

    private fun stopVoice() {
        voiceRunnable?.let { handler.removeCallbacks(it) }
        voiceRunnable = null
        try { voicePlayer?.stop() } catch (e: Exception) { /* not started */ }
        try { voicePlayer?.release() } catch (e: Exception) { /* ignore */ }
        voicePlayer = null
        try { toneGenerator?.release() } catch (e: Exception) { /* ignore */ }
        toneGenerator = null
        val am = audioManager()
        if (am != null) {
            @Suppress("DEPRECATION")
            if (speakerOn) am.isSpeakerphoneOn = false
            savedAudioMode?.let { am.mode = it }
        }
        savedAudioMode = null
    }

    private fun startPulse() {
        val ring = pulseRing ?: return
        pulseAnimator = ObjectAnimator.ofPropertyValuesHolder(
            ring,
            PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 1.45f),
            PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 1.45f),
            PropertyValuesHolder.ofFloat(View.ALPHA, 0.9f, 0f)
        ).apply {
            duration = 1400
            repeatCount = ValueAnimator.INFINITE
            start()
        }
    }

    private fun stopPulse() {
        pulseAnimator?.cancel()
        pulseAnimator = null
        pulseRing?.visibility = View.GONE
    }

    private fun acceptCall() {
        isCallActive = true
        stopRingtone()
        stopVibration()
        stopPulse()

        txtCallStatus.text = "00:00"
        txtCallStatus.setTextColor(Color.parseColor("#22C55E"))

        incomingActionsLayout.visibility = View.GONE
        activeActionsLayout.visibility = View.VISIBLE

        timerRunnable = object : Runnable {
            override fun run() {
                if (!isCallActive) return
                callDurationSeconds++
                val mins = callDurationSeconds / 60
                val secs = callDurationSeconds % 60
                txtCallStatus.text = String.format("%02d:%02d", mins, secs)
                handler.postDelayed(this, 1000L)
            }
        }
        handler.postDelayed(timerRunnable!!, 1000L)
        startVoice()
    }

    private fun endCall() {
        isCallActive = false
        stopRingtone()
        stopVibration()
        stopVoice()
        timerRunnable?.let { handler.removeCallbacks(it) }
        finish()
    }

    private fun startRingtone(ringtoneName: String) {
        if (ringtoneName.equals("Silent", ignoreCase = true)) return

        try {
            // Each named tone maps to a distinct system sound so the setting is audible.
            val type = when (ringtoneName.lowercase()) {
                "marimba" -> RingtoneManager.TYPE_NOTIFICATION
                "digital" -> RingtoneManager.TYPE_ALARM
                else -> RingtoneManager.TYPE_RINGTONE // "Classic" and anything unknown
            }
            val alertUri: Uri = RingtoneManager.getDefaultUri(type)
                ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE)

            ringtonePlayer = RingtoneManager.getRingtone(applicationContext, alertUri)
            ringtonePlayer?.audioAttributes = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                ringtonePlayer?.isLooping = true
            }
            ringtonePlayer?.play()
        } catch (e: Exception) {
            Log.e(TAG, "[FakeCall] Ringtone error: ${e.message}")
        }
    }

    private fun stopRingtone() {
        try {
            ringtonePlayer?.stop()
            ringtonePlayer = null
        } catch (e: Exception) {
            // Ignore
        }
    }

    private fun startVibration() {
        try {
            vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val vm = getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager
                vm?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            }

            val pattern = longArrayOf(0, 1000, 1000)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator?.vibrate(VibrationEffect.createWaveform(pattern, 0))
            } else {
                @Suppress("DEPRECATION")
                vibrator?.vibrate(pattern, 0)
            }
        } catch (e: Exception) {
            Log.e(TAG, "[FakeCall] Vibration error: ${e.message}")
        }
    }

    private fun stopVibration() {
        try {
            vibrator?.cancel()
            vibrator = null
        } catch (e: Exception) {
            // Ignore
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        pulseAnimator?.cancel()
        stopRingtone()
        stopVibration()
        stopVoice()
        timerRunnable?.let { handler.removeCallbacks(it) }
    }

    private fun dpToPx(dp: Int): Int {
        return (dp * resources.displayMetrics.density).toInt()
    }
}
