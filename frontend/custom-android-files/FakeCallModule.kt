package com.nameisrk.aegiswomensafety

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableMap

class FakeCallModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        private const val TAG = "FakeCallModule"
        var instance: FakeCallModule? = null
    }

    init {
        instance = this
    }

    override fun getName(): String {
        return "FakeCallModule"
    }

    @ReactMethod
    fun saveNativeConfig(config: ReadableMap, promise: Promise) {
        try {
            val context = reactApplicationContext
            val prefs = FakeCallScheduler.getPrefs(context)
            val editor = prefs.edit()

            if (config.hasKey("callerName")) {
                editor.putString(FakeCallScheduler.KEY_CALLER_NAME, config.getString("callerName"))
            }
            if (config.hasKey("phoneNumber")) {
                editor.putString(FakeCallScheduler.KEY_PHONE_NUMBER, config.getString("phoneNumber"))
            }
            if (config.hasKey("ringtone")) {
                editor.putString(FakeCallScheduler.KEY_RINGTONE, config.getString("ringtone"))
            }
            if (config.hasKey("vibrate")) {
                editor.putBoolean(FakeCallScheduler.KEY_VIBRATE, config.getBoolean("vibrate"))
            }
            if (config.hasKey("autoPlayVoice")) {
                editor.putBoolean(FakeCallScheduler.KEY_AUTO_PLAY_VOICE, config.getBoolean("autoPlayVoice"))
            }
            if (config.hasKey("delaySeconds")) {
                editor.putInt(FakeCallScheduler.KEY_DELAY_SECONDS, config.getInt("delaySeconds"))
            }
            if (config.hasKey("enabled")) {
                editor.putBoolean(FakeCallScheduler.KEY_ENABLED, config.getBoolean("enabled"))
            }

            editor.apply()
            Log.d(TAG, "[FakeCall] Native config saved successfully")
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "[FakeCall] Failed to save native config: ${e.message}", e)
            promise.reject("SAVE_ERROR", e.message)
        }
    }

    @ReactMethod
    fun getNativeConfig(promise: Promise) {
        try {
            val context = reactApplicationContext
            val prefs = FakeCallScheduler.getPrefs(context)
            val map = Arguments.createMap().apply {
                putString("callerName", prefs.getString(FakeCallScheduler.KEY_CALLER_NAME, "Mom"))
                putString("phoneNumber", prefs.getString(FakeCallScheduler.KEY_PHONE_NUMBER, "+91 98765 43210"))
                putString("ringtone", prefs.getString(FakeCallScheduler.KEY_RINGTONE, "Marimba"))
                putBoolean("vibrate", prefs.getBoolean(FakeCallScheduler.KEY_VIBRATE, true))
                putBoolean("autoPlayVoice", prefs.getBoolean(FakeCallScheduler.KEY_AUTO_PLAY_VOICE, true))
                putInt("delaySeconds", prefs.getInt(FakeCallScheduler.KEY_DELAY_SECONDS, 0))
                putBoolean("isScheduled", FakeCallScheduler.isScheduled(context))
                putBoolean("enabled", prefs.getBoolean(FakeCallScheduler.KEY_ENABLED, true))
            }
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("GET_ERROR", e.message)
        }
    }

    @ReactMethod
    fun scheduleFakeCall(delaySeconds: Int, promise: Promise) {
        try {
            val context = reactApplicationContext
            FakeCallScheduler.schedule(context, delaySeconds)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("SCHEDULE_ERROR", e.message)
        }
    }

    @ReactMethod
    fun cancelScheduledFakeCall(promise: Promise) {
        try {
            val context = reactApplicationContext
            FakeCallScheduler.cancel(context)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("CANCEL_ERROR", e.message)
        }
    }

    @ReactMethod
    fun triggerImmediateFakeCall(promise: Promise) {
        try {
            val context = reactApplicationContext
            FakeCallBroadcastReceiver.triggerFakeCall(context)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("TRIGGER_ERROR", e.message)
        }
    }

    /** Which permissions that make the call reliable with the app closed are granted. */
    @ReactMethod
    fun getReadiness(promise: Promise) {
        try {
            val ctx = reactApplicationContext
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val pm = ctx.getSystemService(Context.POWER_SERVICE) as PowerManager
            val map = Arguments.createMap().apply {
                putBoolean("notifications", NotificationManagerCompat.from(ctx).areNotificationsEnabled())
                putBoolean(
                    "fullScreenIntent",
                    Build.VERSION.SDK_INT < 34 || nm.canUseFullScreenIntent()
                )
                putBoolean("overlay", Settings.canDrawOverlays(ctx))
                putBoolean("batteryUnrestricted", pm.isIgnoringBatteryOptimizations(ctx.packageName))
            }
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("READINESS_ERROR", e.message)
        }
    }

    /** kind: notifications | fullScreenIntent | overlay | battery */
    @ReactMethod
    fun openPermissionSettings(kind: String, promise: Promise) {
        try {
            val ctx = reactApplicationContext
            val intent = FakeCallScheduler.settingsIntent(ctx, kind)
            ctx.startActivity(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("OPEN_SETTINGS_ERROR", e.message)
        }
    }
}
