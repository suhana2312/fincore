"""
FinCore Risk Analytics Engine (Assessment 06)
Computes deterministic velocity, unusual amount ratio, and failure-streak signals
using synthetic data. Risk scores are DECISION SUPPORT ONLY — NOT proof of fraud.
"""

from __future__ import annotations

from collections import defaultdict
from decimal import Decimal
from typing import Any, Dict, List

DECISION_SUPPORT_DISCLAIMER = (
    "Risk scores are probabilistic decision-support indicators generated from synthetic "
    "signals, NOT proof of fraud. Manual analyst review is required before taking action."
)


def score_transactions(transactions: List[Dict[str, Any]]) -> Dict[str, Any]:
    if not transactions:
        return {
            "disclaimer": DECISION_SUPPORT_DISCLAIMER,
            "analyzedCount": 0,
            "flagged": [],
            "summary": {"low": 0, "medium": 0, "high": 0, "critical": 0},
        }

    amounts = [Decimal(str(int(t.get("amount_cents", 0)))) for t in transactions if int(t.get("amount_cents", 0)) > 0]
    avg_cents = sum(amounts, Decimal("0")) / Decimal(len(amounts)) if amounts else Decimal("1")

    user_counts: Dict[str, int] = defaultdict(int)
    user_failures: Dict[str, int] = defaultdict(int)
    for t in transactions:
        uid = str(t.get("initiated_by_user_id") or "system")
        user_counts[uid] += 1
        if str(t.get("status", "")).upper() == "FAILED":
            user_failures[uid] += 1

    flagged: List[Dict[str, Any]] = []
    buckets = {"low": 0, "medium": 0, "high": 0, "critical": 0}

    for t in transactions:
        amt = Decimal(str(int(t.get("amount_cents", 0))))
        uid = str(t.get("initiated_by_user_id") or "system")
        signals: List[Dict[str, Any]] = []
        score = Decimal("0")

        ratio = amt / avg_cents if avg_cents > 0 else Decimal("1")
        if ratio >= Decimal("2.5") and amt >= Decimal("25000"):
            w = min(Decimal("45"), (ratio * Decimal("12")).quantize(Decimal("0.1")))
            score += w
            signals.append({"signal": "unusual_amount_ratio", "weight": float(w), "detail": f"Amount is {ratio:.2f}x trailing batch mean"})

        if user_counts[uid] >= 5:
            w = Decimal("25")
            score += w
            signals.append({"signal": "high_velocity", "weight": float(w), "detail": f"{user_counts[uid]} transactions in analysis window"})

        if user_failures[uid] >= 2:
            w = Decimal("20")
            score += w
            signals.append({"signal": "failure_streak", "weight": float(w), "detail": f"{user_failures[uid]} failed attempts observed"})

        if str(t.get("tx_type", "")).upper() in ("REVERSAL", "REFUND"):
            w = Decimal("15")
            score += w
            signals.append({"signal": "reversal_activity", "weight": float(w), "detail": "Compensating reversal or refund leg"})

        final_score = float(min(Decimal("100"), score))
        if final_score >= 80:
            severity = "CRITICAL"
            buckets["critical"] += 1
        elif final_score >= 60:
            severity = "HIGH"
            buckets["high"] += 1
        elif final_score >= 30:
            severity = "MEDIUM"
            buckets["medium"] += 1
        else:
            severity = "LOW"
            buckets["low"] += 1

        if final_score >= 30:
            flagged.append(
                {
                    "transactionId": t.get("id"),
                    "userId": uid,
                    "riskScore": final_score,
                    "severity": severity,
                    "signals": signals,
                    "confidence": 0.82 if len(signals) >= 2 else 0.68,
                    "recommendation": "Review ledger entries, MFA audit log, and settlement status before action.",
                }
            )

    flagged.sort(key=lambda x: x["riskScore"], reverse=True)
    return {
        "disclaimer": DECISION_SUPPORT_DISCLAIMER,
        "analyzedCount": len(transactions),
        "averageAmountCents": int(avg_cents),
        "flagged": flagged[:20],
        "summary": buckets,
    }
