package com.nameisrk.aegiswomensafety

import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule

class SafetyForegroundModule(private val reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    companion object {
        const val TAG = "SafetyForegroundModule"
        const val MODULE_NAME = "SafetyForegroundModule"

        private var reactAppContext: ReactApplicationContext? = null

        fun sendEvent(eventName: String, params: Any?) {
            try {
                if (eventName == "onEmergencyKeyword") {
                    Log.w(TAG, "[SafetyForegroundModule] Emitting emergency event: $eventName | params=$params")
                } else {
                    Log.d(TAG, "[SafetyForegroundModule] sendEvent: $eventName")
                }
                reactAppContext?.let { context ->
                    if (context.hasActiveReactInstance()) {
                        context
                            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                            ?.emit(eventName, params)
                    } else {
                        Log.w(TAG, "[SafetyForegroundModule] ReactContext has no active instance to emit $eventName immediately.")
                    }
                }
            } catch (e: Exception) {
                Log.e(TAG, "[SafetyForegroundModule] Failed to emit event $eventName: ${e.message}", e)
            }
        }
    }

    init {
        reactAppContext = reactContext
    }

    override fun getName(): String = MODULE_NAME

    @ReactMethod
    fun isIgnoringBatteryOptimizations(promise: Promise) {
        try {
            val pm = reactContext.getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
            promise.resolve(pm.isIgnoringBatteryOptimizations(reactContext.packageName))
        } catch (e: Exception) {
            promise.resolve(false)
        }
    }

    /** Opens the system "let this app run in background?" dialog. Resolves true if already exempt. */
    @ReactMethod
    fun requestIgnoreBatteryOptimizations(promise: Promise) {
        try {
            val pkg = reactContext.packageName
            val pm = reactContext.getSystemService(android.content.Context.POWER_SERVICE) as android.os.PowerManager
            if (pm.isIgnoringBatteryOptimizations(pkg)) {
                promise.resolve(true)
                return
            }
            val intent = Intent(android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = android.net.Uri.parse("package:$pkg")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            try {
                reactContext.startActivity(intent)
            } catch (e: Exception) {
                // Some OEMs block the direct dialog: fall back to the battery-optimization list.
                reactContext.startActivity(
                    Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                )
            }
            promise.resolve(false)
        } catch (e: Exception) {
            Log.e(TAG, "requestIgnoreBatteryOptimizations failed: ${e.message}", e)
            promise.resolve(false)
        }
    }

    @ReactMethod
    fun startSafetyService(title: String?, message: String?, language: String?, promise: Promise) {
        try {
            val targetLang = language ?: "en-US"
            Log.i(TAG, "[SafetyForegroundModule] startSafetyService called with language: $targetLang, title: $title, message: $message")
            val intent = Intent(reactContext, SafetyForegroundService::class.java).apply {
                action = SafetyForegroundService.ACTION_START
                putExtra(SafetyForegroundService.EXTRA_TITLE, title ?: "WomenSafty Safety Mode Active")
                putExtra(SafetyForegroundService.EXTRA_MESSAGE, message ?: "Monitoring live location & emergency voice keywords")
                putExtra(SafetyForegroundService.EXTRA_LANGUAGE, targetLang)
            }

            ContextCompat.startForegroundService(reactContext, intent)
            Log.i(TAG, "[SafetyForegroundModule] ContextCompat.startForegroundService invoked successfully.")
            promise.resolve(true)
        } catch (se: SecurityException) {
            Log.e(TAG, "[SafetyForegroundModule] SecurityException in startSafetyService: ${se.message}", se)
            promise.reject("SECURITY_EXCEPTION", se.message, se)
        } catch (e: Exception) {
            Log.e(TAG, "[SafetyForegroundModule] Exception in startSafetyService: ${e.message}", e)
            promise.reject("START_SERVICE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun updateLanguage(language: String, promise: Promise) {
        try {
            Log.i(TAG, "[SafetyForegroundModule] Updating SafetyForegroundService language to [$language]...")
            val intent = Intent(reactContext, SafetyForegroundService::class.java).apply {
                action = SafetyForegroundService.ACTION_UPDATE_LANGUAGE
                putExtra(SafetyForegroundService.EXTRA_LANGUAGE, language)
            }
            reactContext.startService(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "[SafetyForegroundModule] Error updating language: ${e.message}", e)
            promise.reject("UPDATE_LANGUAGE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun pauseListening(promise: Promise) {
        try {
            val intent = Intent(reactContext, SafetyForegroundService::class.java).apply {
                action = SafetyForegroundService.ACTION_PAUSE_LISTENING
            }
            if (!SafetyForegroundService.isRunning) {
                promise.resolve(false)
                return
            }
            reactContext.startService(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "[SafetyForegroundModule] Error pausing listening: ${e.message}", e)
            promise.reject("PAUSE_LISTENING_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun resumeListening(promise: Promise) {
        try {
            val intent = Intent(reactContext, SafetyForegroundService::class.java).apply {
                action = SafetyForegroundService.ACTION_RESUME_LISTENING
            }
            if (!SafetyForegroundService.isRunning) {
                promise.resolve(false)
                return
            }
            reactContext.startService(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "[SafetyForegroundModule] Error resuming listening: ${e.message}", e)
            promise.reject("RESUME_LISTENING_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun stopSafetyService(promise: Promise) {
        try {
            Log.i(TAG, "[SafetyForegroundModule] Stopping SafetyForegroundService...")
            val intent = Intent(reactContext, SafetyForegroundService::class.java).apply {
                action = SafetyForegroundService.ACTION_STOP
            }
            reactContext.startService(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            Log.e(TAG, "[SafetyForegroundModule] Error stopping SafetyForegroundService: ${e.message}", e)
            promise.reject("STOP_SERVICE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun isServiceRunning(promise: Promise) {
        promise.resolve(SafetyForegroundService.isRunning)
    }

    @ReactMethod
    fun addListener(eventName: String) {
        // Keep for RN NativeEventEmitter compatibility
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        // Keep for RN NativeEventEmitter compatibility
    }
}
