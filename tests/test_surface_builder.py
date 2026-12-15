"""Synthetic feeds only. Exercise the actual solver and payload conversion."""

import json
import unittest
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pandas as pd

from computation import surface_builder as builder
from web_api.app import snapshot_payload


NOW = datetime(2030, 1, 1, 17, 0, tzinfo=timezone.utc)
EXPIRY = "2030-03-01"


class FixedClock(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW.astimezone(tz)


class SurfaceBuilderTests(unittest.TestCase):
    def setUp(self):
        self.stock = Mock(info={"regularMarketPrice": 100}, options=[EXPIRY])
        ticker = patch.object(builder.yf, "Ticker", return_value=self.stock)
        clock = patch.object(builder, "datetime", FixedClock)
        ticker.start()
        clock.start()
        self.addCleanup(ticker.stop)
        self.addCleanup(clock.stop)

    def build(self, *rows):
        self.stock.option_chain.return_value = SimpleNamespace(calls=pd.DataFrame(rows))
        return builder.build_surface("TEST")

    def test_bad_rows_leave_valid_contracts_and_json_safe_dates(self):
        snapshot = self.build(
            {"strike": "broken", "lastPrice": 4},
            {"strike": float("inf"), "lastPrice": 4},
            {"strike": float("nan"), "lastPrice": 4},
            {"strike": 0, "lastPrice": 4},
            {"lastPrice": 4},
            {"strike": 170, "lastPrice": 4},
            {"strike": "100", "bid": 3, "ask": 5, "lastTradeDate": pd.NaT},
            {"strike": 101, "lastPrice": 4, "lastTradeDate": pd.Timestamp("2030-01-01T09:00:00Z")},
        )
        payload = snapshot_payload(snapshot)
        self.assertEqual(payload.expirations, [EXPIRY])
        self.assertEqual([p.strike for p in payload.points], [100, 101])
        self.assertEqual(payload.points[0].option_price, 4)
        self.assertIsNone(payload.points[0].last_trade_time)
        self.assertEqual(payload.points[1].last_trade_time, "2030-01-01T09:00:00+00:00")
        self.assertGreater(payload.points[1].implied_vol, 0)
        json.dumps(payload.model_dump(), allow_nan=False)

    def test_crossed_quote_uses_last_trade_or_skips_row(self):
        snapshot = self.build(
            {"strike": 100, "bid": 9, "ask": 5, "lastPrice": 4},
            {"strike": 101, "bid": 9, "ask": 5},
            {"strike": 102, "bid": 0, "ask": 6, "lastPrice": -1},
        )
        point, = snapshot.points
        self.assertEqual(point.option_price, 4)
        self.assertIsNone(point.bid)
        self.assertIsNone(point.ask)

    def test_skip_broken_chain_and_midnight_utc_expiries_within_cutoff(self):
        # Seven hours to next UTC midnight is within the 0.001-year cutoff.
        broken = (NOW + timedelta(days=10)).date().isoformat()
        self.stock.options = ["invalid", None, "2030-01-01", "2030-01-02", broken, EXPIRY]
        self.stock.option_chain.side_effect = [
            RuntimeError("fixture feed error"),
            SimpleNamespace(calls=pd.DataFrame([{"strike": 100, "lastPrice": 4}])),
        ]
        with self.assertLogs(builder.logger, level="WARNING"):
            snapshot = builder.build_surface("TEST")
        self.assertEqual(snapshot.expirations, [EXPIRY])
        self.assertEqual([call.args[0] for call in self.stock.option_chain.call_args_list], [broken, EXPIRY])

    def test_invalid_spot_falls_back_to_history_or_returns_no_snapshot(self):
        self.stock.info = {"regularMarketPrice": float("nan"), "currentPrice": -3}
        self.stock.history.return_value = pd.DataFrame({"Close": [100]})
        self.assertEqual(self.build({"strike": 100, "lastPrice": 4}).spot_price, 100)
        self.stock.history.return_value = pd.DataFrame({"Close": [0]})
        self.assertIsNone(builder.build_surface("TEST"))

    def test_no_usable_rows_returns_no_snapshot(self):
        with self.assertLogs(builder.logger, level="WARNING"):
            self.assertIsNone(self.build({"lastPrice": 3}, {"strike": None, "lastPrice": 4}))
