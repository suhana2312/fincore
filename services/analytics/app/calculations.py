"""
FinCore Financial Calculations Module (Assessment 05)
Uses Python `decimal.Decimal` exclusively — NEVER binary floating-point —
for fee, daily compound interest, statement reconciliation, and rounding boundaries.
"""

from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_HALF_EVEN, ROUND_HALF_UP, getcontext
from typing import Iterable, List, Dict, Any

# High precision working context
getcontext().prec = 28

CENT = Decimal("0.01")
TRANSFER_FEE_RATE = Decimal("0.0025")       # 0.25%
TRANSFER_FEE_MIN = Decimal("0.10")
TRANSFER_FEE_MAX = Decimal("25.00")
PAYMENT_FEE_RATE = Decimal("0.0150")        # 1.50%
PAYMENT_FEE_FIXED = Decimal("0.30")
DAYS_IN_YEAR = Decimal("365")


def parse_decimal_amount(value: Any, *, allow_zero: bool = False, allow_negative: bool = False) -> Decimal:
    if isinstance(value, float):
        raise ValueError("Binary float amounts are forbidden; pass str, int, or Decimal.")
    try:
        dec = Decimal(str(value))
    except (InvalidOperation, TypeError, ValueError) as exc:
        raise ValueError(f"Invalid decimal amount: {value!r}") from exc
    if dec.is_nan() or dec.is_infinite():
        raise ValueError(f"Non-finite decimal amount: {value!r}")
    if not allow_negative and dec < Decimal("0"):
        raise ValueError(f"Amount cannot be negative: {dec}")
    if not allow_zero and dec == Decimal("0"):
        raise ValueError("Amount must be strictly positive")
    return dec


def round_money(value: Decimal, mode: str = "ROUND_HALF_EVEN") -> Decimal:
    rounding = ROUND_HALF_EVEN if mode == "ROUND_HALF_EVEN" else ROUND_HALF_UP
    return value.quantize(CENT, rounding=rounding)


def calculate_transfer_fee(amount: Any, rounding_mode: str = "ROUND_HALF_EVEN") -> Dict[str, str]:
    """Calculate simulated peer-to-peer transfer fee (0.25%, min $0.10, max $25.00)."""
    amt = parse_decimal_amount(amount)
    raw_fee = amt * TRANSFER_FEE_RATE
    rounded = round_money(raw_fee, mode=rounding_mode)
    bounded = min(TRANSFER_FEE_MAX, max(TRANSFER_FEE_MIN, rounded))
    return {
        "amount": str(round_money(amt)),
        "rawFee": str(raw_fee),
        "fee": str(bounded),
        "totalDebit": str(round_money(amt + bounded)),
        "roundingMode": rounding_mode,
        "minApplied": str(rounded < TRANSFER_FEE_MIN).lower(),
        "maxApplied": str(rounded > TRANSFER_FEE_MAX).lower(),
    }


def calculate_payment_intent_fee(amount: Any, rounding_mode: str = "ROUND_HALF_EVEN") -> Dict[str, str]:
    """Calculate simulated payment processing fee (1.50% + $0.30)."""
    amt = parse_decimal_amount(amount)
    pct_fee = round_money(amt * PAYMENT_FEE_RATE, mode=rounding_mode)
    total_fee = pct_fee + PAYMENT_FEE_FIXED
    net_settlement = round_money(amt - total_fee, mode=rounding_mode)
    return {
        "grossAmount": str(round_money(amt)),
        "percentageFee": str(pct_fee),
        "fixedFee": str(PAYMENT_FEE_FIXED),
        "totalFee": str(total_fee),
        "netSettlement": str(net_settlement),
        "roundingMode": rounding_mode,
    }


def calculate_daily_compound_interest(
    principal: Any,
    annual_rate: Any,
    days: int,
    rounding_mode: str = "ROUND_HALF_EVEN",
) -> Dict[str, str]:
    """Calculate educational simulated savings yield compounded daily using Decimal."""
    p = parse_decimal_amount(principal, allow_zero=True)
    r = parse_decimal_amount(annual_rate, allow_zero=True)
    if days < 0 or days > 3650:
        raise ValueError("days must be between 0 and 3650")
    if r > Decimal("1"):
        raise ValueError("annual_rate must be a decimal fraction (e.g. 0.0325 for 3.25% APY)")

    daily_rate = r / DAYS_IN_YEAR
    balance = p
    accrued_exact = Decimal("0")
    for _ in range(days):
        daily_interest = balance * daily_rate
        accrued_exact += daily_interest
        balance += daily_interest
    rounded_interest = round_money(accrued_exact, mode=rounding_mode)
    return {
        "principal": str(round_money(p)),
        "annualRate": str(r),
        "days": str(days),
        "interestEarned": str(rounded_interest),
        "endingBalance": str(round_money(p + rounded_interest)),
        "roundingMode": rounding_mode,
    }


@dataclass(frozen=True)
class StatementLine:
    direction: str  # DEBIT or CREDIT
    amount: Decimal


def reconcile_statement(
    opening_balance: Any,
    lines: Iterable[Dict[str, Any]],
    reported_closing_balance: Any,
) -> Dict[str, Any]:
    """Verify opening + credits - debits == reported closing balance with zero binary float drift."""
    opening = round_money(parse_decimal_amount(opening_balance, allow_zero=True, allow_negative=True))
    reported = round_money(parse_decimal_amount(reported_closing_balance, allow_zero=True, allow_negative=True))
    debits = Decimal("0.00")
    credits = Decimal("0.00")
    count = 0

    for line in lines:
        direction = str(line.get("direction", "")).upper()
        amt = round_money(parse_decimal_amount(line.get("amount"), allow_zero=False))
        if direction == "DEBIT":
            debits += amt
        elif direction == "CREDIT":
            credits += amt
        else:
            raise ValueError(f"Unsupported ledger direction: {direction!r}")
        count += 1

    computed = opening + credits - debits
    discrepancy = reported - computed
    return {
        "lineCount": count,
        "openingBalance": str(opening),
        "totalCredits": str(credits),
        "totalDebits": str(debits),
        "computedClosingBalance": str(computed),
        "reportedClosingBalance": str(reported),
        "discrepancy": str(discrepancy),
        "matched": discrepancy == Decimal("0.00"),
    }


def reconcile_provider_batch(
    internal_records: List[Dict[str, Any]],
    provider_records: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """Compare internal ledger records vs provider settlement batch by eventId."""
    internal_map = {str(r["eventId"]): round_money(parse_decimal_amount(r["amount"])) for r in internal_records}
    provider_map = {str(r["eventId"]): round_money(parse_decimal_amount(r["amount"])) for r in provider_records}
    all_keys = sorted(set(internal_map) | set(provider_map))
    results = []
    mismatches = 0

    for key in all_keys:
        if key not in internal_map:
            mismatches += 1
            results.append({"eventId": key, "status": "MISSING_INTERNAL", "internal": None, "provider": str(provider_map[key]), "discrepancy": str(provider_map[key])})
        elif key not in provider_map:
            mismatches += 1
            results.append({"eventId": key, "status": "MISSING_PROVIDER", "internal": str(internal_map[key]), "provider": None, "discrepancy": str(-internal_map[key])})
        else:
            diff = provider_map[key] - internal_map[key]
            status = "MATCHED" if diff == Decimal("0.00") else "AMOUNT_MISMATCH"
            if diff != Decimal("0.00"):
                mismatches += 1
            results.append({"eventId": key, "status": status, "internal": str(internal_map[key]), "provider": str(provider_map[key]), "discrepancy": str(diff)})

    return {
        "checkedCount": len(all_keys),
        "matchedCount": len(all_keys) - mismatches,
        "discrepancyCount": mismatches,
        "records": results,
    }
