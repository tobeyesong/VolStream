"""No network. Use real async scheduling with controlled worker completions."""

import asyncio
import threading
import unittest
from unittest.mock import patch

from fastapi import HTTPException

from computation.surface_builder import SurfacePointData, VolSurfaceSnapshot
from web_api import app as api


def snapshot(ticker="TEST", timestamp=1234):
    return VolSurfaceSnapshot(
        ticker=ticker, spot_price=100, timestamp_ms=timestamp,
        expirations=["2030-02-01"],
        points=[SurfacePointData(100, 1, 0.1, 0.3, 4, "2030-02-01")],
    )


class SurfaceCacheTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        feed = patch.object(api, "build_surface")
        cache = patch.object(api, "surface_cache", api.SurfaceCache())
        self.build = feed.start()
        self.cache = cache.start()
        self.addCleanup(feed.stop)
        self.addCleanup(cache.stop)

    async def assert_status(self, symbol, status):
        with self.assertRaises(HTTPException) as caught:
            await api.get_surface(symbol)
        self.assertEqual(caught.exception.status_code, status)

    def block_test_symbol(self):
        loop = asyncio.get_running_loop()
        started = asyncio.Event()
        release = threading.Event()
        self.addCleanup(release.set)

        def feed(ticker, **kwargs):
            if ticker == "TEST":
                loop.call_soon_threadsafe(started.set)
                if not release.wait(timeout=5):
                    raise RuntimeError("test did not release the mock feed")
            return snapshot(ticker)

        self.build.side_effect = feed
        return started, release

    async def test_normalized_symbol_ttl_lru_and_original_timestamp(self):
        self.cache.capacity = 2
        self.build.side_effect = lambda ticker, **kw: snapshot(ticker, self.build.call_count)
        with patch.object(api, "monotonic", return_value=0) as clock:
            first = await api.get_surface(" test ")
            self.assertEqual(first.ticker, "TEST")
            await api.get_surface("SECOND")
            clock.return_value = 9
            self.assertEqual((await api.get_surface("TEST")).timestamp_ms, 1)
            await api.get_surface("THIRD")
            self.assertEqual((await api.get_surface("SECOND")).timestamp_ms, 4)
            self.assertEqual(len(self.cache._ready), 2)
            clock.return_value = 19
            self.assertEqual((await api.get_surface("SECOND")).timestamp_ms, 5)

    async def test_duplicates_share_work_and_another_symbol_can_finish(self):
        started, release = self.block_test_symbol()
        tasks = [asyncio.create_task(api.get_surface("test")) for _ in range(12)]
        await asyncio.wait_for(started.wait(), 2)
        tasks[0].cancel()
        with self.assertRaises(asyncio.CancelledError):
            await tasks[0]
        other = await asyncio.wait_for(api.get_surface("OTHER"), 2)
        self.assertEqual(other.ticker, "OTHER")
        release.set()
        replies = await asyncio.gather(*tasks[1:])
        self.assertTrue(all(result.timestamp_ms == 1234 for result in replies))
        self.assertEqual(self.build.call_count, 2)
        self.assertFalse(self.cache._pending)

    async def test_failures_and_empty_surfaces_are_never_cached(self):
        empty = snapshot()
        empty.points.clear()
        self.build.side_effect = [None, empty, RuntimeError("mock outage"), snapshot()]
        await self.assert_status("TEST", 404)
        await self.assert_status("TEST", 404)
        with self.assertLogs(api.logger, level="WARNING"):
            await self.assert_status("TEST", 502)
        self.assertFalse(self.cache._pending)
        self.assertEqual((await api.get_surface("TEST")).timestamp_ms, 1234)
        self.assertEqual(self.build.call_count, 4)

    async def test_timeout_bounds_orphans_and_late_result_is_discarded(self):
        started, release = self.block_test_symbol()
        self.cache.timeout = 0.1
        self.cache.max_builds = 1
        request = asyncio.create_task(self.assert_status("TEST", 504))
        await asyncio.wait_for(started.wait(), 2)
        await self.assert_status("OTHER", 503)
        await asyncio.wait_for(request, 2)
        await self.assert_status("TEST", 504)
        await self.assert_status("OTHER", 503)
        self.assertEqual(self.build.call_count, 1)
        release.set()
        await asyncio.wait_for(asyncio.gather(*(task for _, task in self.cache._pending.values())), 2)
        self.assertFalse(self.cache._pending)
        self.assertFalse(self.cache._ready)
        self.cache.timeout = 5
        await api.get_surface("TEST")
        self.assertEqual(self.build.call_count, 2)

    async def test_reject_empty_and_unbounded_cache_keys(self):
        await self.assert_status(" ", 422)
        await self.assert_status("x" * 33, 422)
        self.build.assert_not_called()
