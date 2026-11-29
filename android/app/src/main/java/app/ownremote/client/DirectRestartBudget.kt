package app.ownremote.client

internal class DirectRestartBudget {
    private val recent = ArrayDeque<Long>(burstLimit)

    fun delayMillis(now: Long): Long {
        while (recent.firstOrNull()?.let { now - it >= burstWindowMillis } == true) {
            recent.removeFirst()
        }
        val minimumDelay = recent.lastOrNull()?.let { it + minimumIntervalMillis - now } ?: 0L
        val burstDelay = if (recent.size == burstLimit) recent.first() + burstWindowMillis - now else 0L
        return maxOf(0L, minimumDelay, burstDelay)
    }

    fun started(now: Long) {
        check(delayMillis(now) == 0L)
        recent.addLast(now)
    }

    private companion object {
        // Keep slack against the receiver's 4 s minimum and rolling 30 s budget.
        const val minimumIntervalMillis = 8_000L
        const val burstWindowMillis = 35_000L
        const val burstLimit = 4
    }
}
