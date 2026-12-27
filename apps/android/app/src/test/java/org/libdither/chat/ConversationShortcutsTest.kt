package org.libdither.chat

import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Test

class ConversationShortcutsTest {
    @Test
    fun keepsInboxOrderAndCapabilitiesWithinTheDeviceLimit() {
        val items = JSONArray("""[
            {"conversationId":"", "title":"Missing"},
            {"conversationId":"club", "title":"Club", "avatar":"/image/club", "files":true},
            {"conversationId":"club", "title":"Duplicate"},
            {"conversationId":"team", "title":"Team", "avatar":"https://example.com/pic"},
            {"conversationId":"class", "title":"Class"}
        ]""")
        assertEquals(listOf(
            ConversationShortcuts.Target("club", "Club", "/image/club", true),
            ConversationShortcuts.Target("team", "Team", null, false),
        ), ConversationShortcuts.targets(items, 2))
    }
}
