package org.libdither.chat

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.media.AudioAttributes
import android.media.RingtoneManager

/**
 * Notification channel definitions and registration for the Android app.
 *
 * A channel that already exists keeps the sound and importance its owner set; only its label updates.
 * Retired channel ids in [OLD_CHANNELS] are removed so obsolete channels do not linger in system settings.
 */
internal object NotificationChannels {
    /**
     * The sound band (docs/notifications.md, "One scale"): the only ones that sound. The ids are older than the tiers
     * and the scale, so the sounds set on them stay.
     */
    const val MESSAGES = "messages"

    /**
     * Show (a Conversation under the tiers, docs/notifications.md "One scale"): minimized, in the shade only, with no
     * sound, vibration, status-bar icon or lock-screen card. A new id: Android never lowers a channel's importance once
     * it is made, so the old "messages-quiet" (low) is deleted instead ([OLD_CHANNELS]).
     */
    const val QUIET = "messages-shade"

    /** The ranked list's rows: silent too, with a channel of their own so they can be turned off alone. */
    const val LIST = "list"
    const val CALLS = "calls"
    const val PLAYING = "playing"

    /** Calls ringing you: the one channel that rings, with the phone's ringtone. */
    const val RINGS = "rings"
    const val UPLOADS = "uploads"

    /** Channels this app made once and no longer uses: the old silent channel, and the next look's bundle. */
    private val OLD_CHANNELS = listOf("messages-quiet", "next-look")

    fun ensure(c: Context) {
        val nm = c.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannels(
            listOf(
                NotificationChannel(MESSAGES, "Sound", NotificationManager.IMPORTANCE_HIGH),
                NotificationChannel(QUIET, "Show (silent, in the shade)", NotificationManager.IMPORTANCE_MIN),
                NotificationChannel(LIST, "Ranked list (silent)", NotificationManager.IMPORTANCE_LOW),
                NotificationChannel(CALLS, "Ongoing call", NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) },
                NotificationChannel(PLAYING, "Playing", NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) },
                NotificationChannel(RINGS, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
                    setShowBadge(false)
                    setSound(
                        RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE),
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                            .build(),
                    )
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 800, 800)
                    lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                },
                NotificationChannel(UPLOADS, "History uploads", NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) },
            ),
        )
        for (id in OLD_CHANNELS) {
            if (nm.getNotificationChannel(id) != null) nm.deleteNotificationChannel(id)
        }
    }
}
