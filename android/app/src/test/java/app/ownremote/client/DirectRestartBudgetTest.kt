package app.ownremote.client

import org.junit.Assert.assertEquals
import org.junit.Test

class DirectRestartBudgetTest {
    @Test
    fun minimumIntervalAndBurstLimitUseTheMonotonicClock() {
        val budget = DirectRestartBudget()
        for (start in listOf(0L, 8_000L, 16_000L, 24_000L)) {
            assertEquals(0L, budget.delayMillis(start))
            budget.started(start)
            assertEquals(if (start == 24_000L) 11_000L else 8_000L, budget.delayMillis(start))
        }
        assertEquals(1L, budget.delayMillis(34_999L))
        assertEquals(0L, budget.delayMillis(35_000L))
        budget.started(35_000L)
        assertEquals(8_000L, budget.delayMillis(35_000L))
    }

    @Test
    fun healthyLongSessionCanStartManyRateLimitedRestarts() {
        val budget = DirectRestartBudget()
        for (index in 0..20) {
            val start = index * 10_000L
            assertEquals(0L, budget.delayMillis(start))
            budget.started(start)
        }
    }
}
