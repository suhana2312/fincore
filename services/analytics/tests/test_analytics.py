"""Automated verification suite for FinCore Python Decimal, Risk, and Pipeline service."""

from __future__ import annotations

import json
import sys
import tempfile
import time
import unittest
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from app.calculations import (
    calculate_daily_compound_interest,
    calculate_payment_intent_fee,
    calculate_transfer_fee,
    reconcile_provider_batch,
    reconcile_statement,
)
from app.pipeline import run_knowledge_pipeline
from app.risk_engine import DECISION_SUPPORT_DISCLAIMER, score_transactions


class TestFinCoreAnalytics(unittest.TestCase):
    def test_transfer_fee_boundaries_and_bankers_rounding(self):
        # Reject binary floats explicitly
        with self.assertRaises(ValueError):
            calculate_transfer_fee(12.50)

        # Min floor $0.10
        small = calculate_transfer_fee("10.00")
        self.assertEqual(small["fee"], "0.10")
        self.assertEqual(small["minApplied"], "true")

        # Max cap $25.00
        huge = calculate_transfer_fee("20000.00")
        self.assertEqual(huge["fee"], "25.00")
        self.assertEqual(huge["maxApplied"], "true")

        # Rounding boundary: 0.25% of $6.00 = $0.015 (below min), $50.00 -> $0.125
        # ROUND_HALF_EVEN rounds $0.125 -> $0.12 (even hundredth)
        even = calculate_transfer_fee("50.00", "ROUND_HALF_EVEN")
        self.assertEqual(even["rawFee"], "0.125000")
        self.assertEqual(even["fee"], "0.12")

        # ROUND_HALF_UP rounds $0.125 -> $0.13
        up = calculate_transfer_fee("50.00", "ROUND_HALF_UP")
        self.assertEqual(up["fee"], "0.13")

    def test_payment_intent_fee_exact_decimal(self):
        res = calculate_payment_intent_fee("89.00")
        self.assertEqual(res["percentageFee"], "1.34")
        self.assertEqual(res["fixedFee"], "0.30")
        self.assertEqual(res["totalFee"], "1.64")
        self.assertEqual(res["netSettlement"], "87.36")

    def test_daily_compound_interest(self):
        res = calculate_daily_compound_interest("10000.00", "0.0365", 30)
        self.assertEqual(Decimal(res["interestEarned"]) > Decimal("30.00"), True)
        self.assertEqual(Decimal(res["endingBalance"]) > Decimal("10030.00"), True)

    def test_statement_reconciliation_zero_drift(self):
        lines = [
            {"direction": "CREDIT", "amount": "0.10"},
            {"direction": "CREDIT", "amount": "0.20"},
            {"direction": "DEBIT", "amount": "0.30"},
        ]
        res = reconcile_statement("100.00", lines, "100.00")
        self.assertTrue(res["matched"])
        self.assertEqual(res["discrepancy"], "0.00")

        mismatch = reconcile_statement("100.00", lines, "99.99")
        self.assertFalse(mismatch["matched"])
        self.assertEqual(mismatch["discrepancy"], "-0.01")

    def test_provider_batch_reconciliation(self):
        internal = [
            {"eventId": "evt_1", "amount": "100.00"},
            {"eventId": "evt_2", "amount": "245.00"},
            {"eventId": "evt_3", "amount": "50.00"},
        ]
        provider = [
            {"eventId": "evt_1", "amount": "100.00"},
            {"eventId": "evt_2", "amount": "244.00"},
            {"eventId": "evt_4", "amount": "12.00"},
        ]
        res = reconcile_provider_batch(internal, provider)
        self.assertEqual(res["matchedCount"], 1)
        self.assertEqual(res["discrepancyCount"], 3)
        statuses = {r["eventId"]: r["status"] for r in res["records"]}
        self.assertEqual(statuses["evt_2"], "AMOUNT_MISMATCH")
        self.assertEqual(statuses["evt_3"], "MISSING_PROVIDER")
        self.assertEqual(statuses["evt_4"], "MISSING_INTERNAL")

    def test_risk_engine_decision_support_signals(self):
        txs = [
            {"id": "t1", "initiated_by_user_id": "u1", "tx_type": "TRANSFER", "status": "SETTLED", "amount_cents": 5000},
            {"id": "t2", "initiated_by_user_id": "u1", "tx_type": "TRANSFER", "status": "SETTLED", "amount_cents": 6000},
            {"id": "t3", "initiated_by_user_id": "u1", "tx_type": "TRANSFER", "status": "FAILED", "amount_cents": 7000},
            {"id": "t4", "initiated_by_user_id": "u1", "tx_type": "TRANSFER", "status": "FAILED", "amount_cents": 5500},
            {"id": "t5", "initiated_by_user_id": "u1", "tx_type": "TRANSFER", "status": "SETTLED", "amount_cents": 5200},
            {"id": "t6", "initiated_by_user_id": "u1", "tx_type": "TRANSFER", "status": "SETTLED", "amount_cents": 150000},
        ]
        res = score_transactions(txs)
        self.assertEqual(res["disclaimer"], DECISION_SUPPORT_DISCLAIMER)
        self.assertGreaterEqual(len(res["flagged"]), 1)
        top = res["flagged"][0]
        self.assertEqual(top["transactionId"], "t6")
        self.assertIn(top["severity"], ("HIGH", "CRITICAL"))

    def test_pipeline_resumable_idempotent_and_malformed_handling(self):
        docs = [
            {"docKey": "d1", "title": "Fees", "content": "Transfer fee is 0.25 percent rounded half even."},
            {"docKey": "d2", "title": "Fees Copy", "content": "Transfer fee is 0.25 percent rounded half even."},  # duplicate content hash
            {"docKey": "d3", "title": "Old", "content": "Revoked draft", "revoked": True},
            {"docKey": "", "title": "Broken", "content": ""},  # malformed
            "not-a-dict",  # malformed
        ]
        with tempfile.TemporaryDirectory() as td:
            cp = str(Path(td) / "checkpoint.json")
            first = run_knowledge_pipeline(docs, checkpoint_path=cp)
            self.assertEqual(first["emittedChunks"], 1)
            self.assertEqual(first["skippedDuplicates"], 1)
            self.assertEqual(first["skippedRevoked"], 1)
            self.assertEqual(first["errorCount"], 2)

            # Re-run resumes cleanly and emits 0 duplicates
            second = run_knowledge_pipeline(docs, checkpoint_path=cp)
            self.assertEqual(second["emittedChunks"], 0)
            self.assertEqual(second["skippedDuplicates"], 2)

    def test_decimal_fee_benchmark_10k_ops(self):
        t0 = time.perf_counter()
        for i in range(1, 10001):
            calculate_transfer_fee(f"{i}.25")
        elapsed_ms = (time.perf_counter() - t0) * 1000
        self.assertLess(elapsed_ms, 2000)

    def test_asgi_http_endpoints_auth_and_validation(self):
        import asyncio
        from app.main import INTERNAL_API_KEY, app as asgi_app

        async def call_asgi(method: str, path: str, body: dict | None = None, headers: dict | None = None):
            raw_body = json.dumps(body).encode("utf-8") if body is not None else b""
            hdrs = [(b"content-type", b"application/json")]
            for k, v in (headers or {}).items():
                hdrs.append((k.lower().encode("utf-8"), v.encode("utf-8")))
            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": method,
                "scheme": "http",
                "path": path,
                "raw_path": path.encode("utf-8"),
                "query_string": b"",
                "headers": hdrs,
            }
            sent = False

            async def receive():
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": raw_body, "more_body": False}
                return {"type": "http.disconnect"}

            status_code = 0
            chunks = []

            async def send(msg):
                nonlocal status_code
                if msg["type"] == "http.response.start":
                    status_code = msg["status"]
                elif msg["type"] == "http.response.body":
                    chunks.append(msg.get("body", b""))

            await asgi_app(scope, receive, send)
            return status_code, json.loads(b"".join(chunks).decode("utf-8"))

        async def run_checks():
            s, data = await call_asgi("GET", "/health")
            self.assertEqual(s, 200)
            self.assertEqual(data["status"], "ok")

            s, data = await call_asgi("GET", "/ready")
            self.assertEqual(s, 200)
            self.assertTrue(data["ready"])

            # Auth enforced on protected calc routes
            s, _ = await call_asgi("POST", "/api/v1/calc/transfer-fee", {"amount": "50.00"})
            self.assertEqual(s, 401)

            # Invalid binary float / negative amount rejected with 400
            s, _ = await call_asgi(
                "POST",
                "/api/v1/calc/transfer-fee",
                {"amount": 50.25},
                {"x-api-key": INTERNAL_API_KEY},
            )
            self.assertEqual(s, 400)

            s, _ = await call_asgi(
                "POST",
                "/api/v1/calc/transfer-fee",
                {"amount": "-10.00"},
                {"x-api-key": INTERNAL_API_KEY},
            )
            self.assertEqual(s, 400)

            # Valid transfer fee returns ROUND_HALF_EVEN Decimal output
            s, data = await call_asgi(
                "POST",
                "/api/v1/calc/transfer-fee",
                {"amount": "50.00", "roundingMode": "ROUND_HALF_EVEN"},
                {"x-api-key": INTERNAL_API_KEY},
            )
            self.assertEqual(s, 200)
            self.assertEqual(data["fee"], "0.12")

            # Live risk scoring endpoint returns disclaimer
            s, data = await call_asgi(
                "POST",
                "/api/v1/risk/score",
                {"transactions": [{"id": "t1", "initiated_by_user_id": "u1", "amount_cents": 50000, "status": "SETTLED"}]},
                {"x-api-key": INTERNAL_API_KEY},
            )
            self.assertEqual(s, 200)
            self.assertIn("NOT proof of fraud", data["disclaimer"])

        asyncio.run(run_checks())


if __name__ == "__main__":
    unittest.main(verbosity=2)
