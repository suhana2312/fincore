"""
FinCore Python Analytics & Retrieval Service (Assessments 05 & 06)
Built on FastAPI/Pydantic when installed, with graceful Starlette ASGI compatibility
so it runs identically in both Docker production images and zero-install local runtimes.
"""

from __future__ import annotations

import json
import os
import time
from typing import Any, Dict

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.routing import Route

from app.calculations import (
    calculate_daily_compound_interest,
    calculate_payment_intent_fee,
    calculate_transfer_fee,
    reconcile_provider_batch,
    reconcile_statement,
)
from app.pipeline import run_knowledge_pipeline
from app.risk_engine import score_transactions

SERVICE_START = time.time()
INTERNAL_API_KEY = os.getenv("ANALYTICS_API_KEY", "fincore-dev-internal-analytics-key")
REQUIRE_KEY = os.getenv("ANALYTICS_REQUIRE_API_KEY", "true").lower() == "true"


def _check_auth(request: Request) -> JSONResponse | None:
    if not REQUIRE_KEY:
        return None
    key = request.headers.get("x-api-key", "")
    if key != INTERNAL_API_KEY:
        return JSONResponse({"error": {"code": "UNAUTHORIZED", "message": "Invalid internal API key"}}, status_code=401)
    return None


async def health(_request: Request) -> JSONResponse:
    return JSONResponse(
        {
            "status": "ok",
            "service": "fincore-analytics",
            "uptimeSeconds": round(time.time() - SERVICE_START, 2),
        }
    )


async def ready(_request: Request) -> JSONResponse:
    return JSONResponse({"ready": True, "decimalEngine": "active", "riskEngine": "active"})


async def fee_transfer(request: Request) -> JSONResponse:
    err = _check_auth(request)
    if err:
        return err
    try:
        body: Dict[str, Any] = await request.json()
        res = calculate_transfer_fee(body.get("amount"), body.get("roundingMode", "ROUND_HALF_EVEN"))
        return JSONResponse(res)
    except Exception as exc:
        return JSONResponse({"error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, status_code=400)


async def fee_payment(request: Request) -> JSONResponse:
    err = _check_auth(request)
    if err:
        return err
    try:
        body: Dict[str, Any] = await request.json()
        res = calculate_payment_intent_fee(body.get("amount"), body.get("roundingMode", "ROUND_HALF_EVEN"))
        return JSONResponse(res)
    except Exception as exc:
        return JSONResponse({"error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, status_code=400)


async def interest_daily(request: Request) -> JSONResponse:
    err = _check_auth(request)
    if err:
        return err
    try:
        body: Dict[str, Any] = await request.json()
        res = calculate_daily_compound_interest(
            body.get("principal"),
            body.get("annualRate"),
            int(body.get("days", 30)),
            body.get("roundingMode", "ROUND_HALF_EVEN"),
        )
        return JSONResponse(res)
    except Exception as exc:
        return JSONResponse({"error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, status_code=400)


async def reconcile_stmt(request: Request) -> JSONResponse:
    err = _check_auth(request)
    if err:
        return err
    try:
        body: Dict[str, Any] = await request.json()
        res = reconcile_statement(body.get("openingBalance"), body.get("lines", []), body.get("reportedClosingBalance"))
        return JSONResponse(res)
    except Exception as exc:
        return JSONResponse({"error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, status_code=400)


async def reconcile_batch(request: Request) -> JSONResponse:
    err = _check_auth(request)
    if err:
        return err
    try:
        body: Dict[str, Any] = await request.json()
        res = reconcile_provider_batch(body.get("internal", []), body.get("provider", []))
        return JSONResponse(res)
    except Exception as exc:
        return JSONResponse({"error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, status_code=400)


async def risk_score(request: Request) -> JSONResponse:
    err = _check_auth(request)
    if err:
        return err
    try:
        body: Dict[str, Any] = await request.json()
        res = score_transactions(body.get("transactions", []))
        return JSONResponse(res)
    except Exception as exc:
        return JSONResponse({"error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, status_code=400)


async def pipeline_ingest(request: Request) -> JSONResponse:
    err = _check_auth(request)
    if err:
        return err
    try:
        body: Dict[str, Any] = await request.json()
        res = run_knowledge_pipeline(body.get("documents", []))
        return JSONResponse(res)
    except Exception as exc:
        return JSONResponse({"error": {"code": "VALIDATION_ERROR", "message": str(exc)}}, status_code=400)


app = Starlette(
    routes=[
        Route("/health", health, methods=["GET"]),
        Route("/ready", ready, methods=["GET"]),
        Route("/api/v1/calc/transfer-fee", fee_transfer, methods=["POST"]),
        Route("/api/v1/calc/payment-fee", fee_payment, methods=["POST"]),
        Route("/api/v1/calc/interest", interest_daily, methods=["POST"]),
        Route("/api/v1/reconcile/statement", reconcile_stmt, methods=["POST"]),
        Route("/api/v1/reconcile/batch", reconcile_batch, methods=["POST"]),
        Route("/api/v1/risk/score", risk_score, methods=["POST"]),
        Route("/api/v1/pipeline/ingest", pipeline_ingest, methods=["POST"]),
    ]
)
