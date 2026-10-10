package com.nameisrk.aegiswomensafety

import android.graphics.drawable.Icon
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import android.util.Log
import android.widget.Toast
import androidx.annotation.RequiresApi

@RequiresApi(Build.VERSION_CODES.N)
class FakeCallTileService : TileService() {

    companion object {
        private const val TAG = "FakeCallTileService"
    }

    override fun onStartListening() {
        super.onStartListening()
        updateTileState()
    }

    private fun updateTileState() {
        val tile = qsTile ?: return
        val isScheduled = FakeCallScheduler.isScheduled(this)

        if (isScheduled) {
            tile.state = Tile.STATE_ACTIVE
            tile.label = "Fake Call Scheduled"
        } else {
            tile.state = Tile.STATE_INACTIVE
            tile.label = "Fake Call"
        }

        try {
            // Match our app launcher icon
            tile.icon = Icon.createWithResource(this, R.mipmap.ic_launcher)
        } catch (e: Exception) {
            // Fallback
        }

        tile.updateTile()
    }

    private fun openSettings(kind: String) {
        val intent = FakeCallScheduler.settingsIntent(this, kind)
        if (Build.VERSION.SDK_INT >= 34) {
            val pi = android.app.PendingIntent.getActivity(
                this, 4404, intent,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
            )
            startActivityAndCollapse(pi)
        } else {
            @Suppress("DEPRECATION")
            startActivityAndCollapse(intent)
        }
    }

    /** Asks for a missing permission right when the tile is used; "Not now" still places the call. */
    private fun askForPermission(missing: List<String>) {
        val first = missing.first()
        val names = missing.joinToString(", ") { FakeCallScheduler.permissionLabel(it) }
        val dialog = android.app.AlertDialog.Builder(this)
            .setTitle("Allow permission for Fake Call")
            .setMessage(
                "To show the call on your lock screen even when the app is closed, allow: $names. " +
                    "Without it the call may not appear."
            )
            .setPositiveButton("Allow") { _, _ -> openSettings(first) }
            .setNegativeButton("Not now") { _, _ -> placeCall() }
            .create()
        showDialog(dialog)
    }

    override fun onClick() {
        super.onClick()
        Log.d(TAG, "[FakeCall] Quick Settings Tile clicked")

        // Cancelling a pending call never needs permissions; only ask when about to place one.
        if (!FakeCallScheduler.isScheduled(this)) {
            val missing = FakeCallScheduler.missingCriticalPermissions(this)
            if (missing.isNotEmpty()) {
                askForPermission(missing)
                return
            }
        }
        placeCall()
    }

    private fun placeCall() {

        val isScheduled = FakeCallScheduler.isScheduled(this)

        if (isScheduled) {
            // User taps active tile -> Cancel scheduled fake call
            FakeCallScheduler.cancel(this)
            Toast.makeText(this, "🛡️ Fake Call cancelled", Toast.LENGTH_SHORT).show()
            updateTileState()
        } else {
            // Read saved native config and schedule
            val prefs = FakeCallScheduler.getPrefs(this)
            val delaySeconds = prefs.getInt(FakeCallScheduler.KEY_DELAY_SECONDS, 0)
            val callerName = prefs.getString(FakeCallScheduler.KEY_CALLER_NAME, "Mom") ?: "Mom"

            Log.d(TAG, "[FakeCall] Tile triggering with caller=$callerName, delaySeconds=$delaySeconds")

            if (delaySeconds <= 0) {
                // A tile click may start an activity from the background, so launch the call
                // screen directly and collapse the shade: no alarm, no delay.
                FakeCallScheduler.cancel(this)
                val callIntent = FakeCallActivity.buildIntentFromPrefs(this)
                if (Build.VERSION.SDK_INT >= 34) {
                    val pi = android.app.PendingIntent.getActivity(
                        this, 4403, callIntent,
                        android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE
                    )
                    startActivityAndCollapse(pi)
                } else {
                    @Suppress("DEPRECATION")
                    startActivityAndCollapse(callIntent)
                }
            } else {
                FakeCallScheduler.schedule(this, delaySeconds)
                val delayText = if (delaySeconds >= 60) "${delaySeconds / 60}m" else "${delaySeconds}s"
                Toast.makeText(this, "🛡️ Fake Call scheduled in $delayText ($callerName)", Toast.LENGTH_SHORT).show()
                updateTileState()
            }
        }
    }
}
