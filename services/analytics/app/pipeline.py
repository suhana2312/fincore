"""
FinCore Python AI Data & Knowledge Pipeline (Assessment 05 AI Extension)
Implements typed validation, normalization, deduplication, chunking,
deterministic hash embeddings, idempotent batch processing, and resumable state.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any, Dict, List


def normalize_text(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip())


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def chunk_text(text: str, max_chars: int = 320, overlap: int = 40) -> List[str]:
    clean = normalize_text(text)
    if not clean:
        return []
    if len(clean) <= max_chars:
        return [clean]
    chunks: List[str] = []
    start = 0
    while start < len(clean):
        end = min(len(clean), start + max_chars)
        chunks.append(clean[start:end].strip())
        if end == len(clean):
            break
        start = max(0, end - overlap)
    return chunks


def deterministic_embedding(text: str, dim: int = 64) -> List[float]:
    vec = [0.0] * dim
    tokens = [t for t in re.sub(r"[^a-z0-9\s]", " ", text.lower()).split() if len(t) >= 2]
    if not tokens:
        return vec
    for tok in tokens:
        digest = hashlib.sha256(tok.encode("utf-8")).digest()
        for i in range(4):
            idx = digest[i * 2] % dim
            sign = 1.0 if digest[i * 2 + 1] % 2 == 0 else -1.0
            vec[idx] += sign
    norm = math.sqrt(sum(v * v for v in vec))
    return [round(v / norm, 6) for v in vec] if norm > 0 else vec


def run_knowledge_pipeline(
    documents: List[Dict[str, Any]],
    *,
    checkpoint_path: str | None = None,
    embedding_version: str = "fincore-py-hash-v1",
) -> Dict[str, Any]:
    """
    Process raw documents idempotently:
    - Rejects malformed/empty records into `errors` (does not abort batch)
    - Deduplicates by content SHA-256 hash
    - Skips revoked documents
    - Persists resumable checkpoint if `checkpoint_path` is provided
    """
    seen_hashes = set()
    processed_doc_keys = set()

    if checkpoint_path and Path(checkpoint_path).exists():
        state = json.loads(Path(checkpoint_path).read_text(encoding="utf-8"))
        seen_hashes.update(state.get("seenHashes", []))
        processed_doc_keys.update(state.get("processedDocKeys", []))

    emitted_chunks: List[Dict[str, Any]] = []
    skipped_duplicates = 0
    skipped_revoked = 0
    errors: List[Dict[str, Any]] = []

    for idx, doc in enumerate(documents):
        if not isinstance(doc, dict):
            errors.append({"index": idx, "reason": "malformed_record_not_object"})
            continue
        doc_key = str(doc.get("docKey") or "").strip()
        title = normalize_text(str(doc.get("title") or ""))
        content = normalize_text(str(doc.get("content") or ""))
        if not doc_key or not title or not content:
            errors.append({"index": idx, "docKey": doc_key or None, "reason": "missing_required_fields"})
            continue
        if doc.get("revoked") is True:
            skipped_revoked += 1
            continue

        content_hash = sha256_text(content)
        if content_hash in seen_hashes or doc_key in processed_doc_keys:
            skipped_duplicates += 1
            continue

        seen_hashes.add(content_hash)
        processed_doc_keys.add(doc_key)
        for c_idx, chunk in enumerate(chunk_text(content)):
            emitted_chunks.append(
                {
                    "id": f"{doc_key}:{c_idx}",
                    "docKey": doc_key,
                    "title": title,
                    "tenantId": doc.get("tenantId", "global"),
                    "accessScope": doc.get("accessScope", "all"),
                    "chunkIndex": c_idx,
                    "content": chunk,
                    "contentHash": content_hash,
                    "embeddingVersion": embedding_version,
                    "embedding": deterministic_embedding(f"{title} {chunk}"),
                }
            )

    if checkpoint_path:
        cp = Path(checkpoint_path)
        cp.parent.mkdir(parents=True, exist_ok=True)
        cp.write_text(
            json.dumps(
                {
                    "seenHashes": sorted(seen_hashes),
                    "processedDocKeys": sorted(processed_doc_keys),
                },
                indent=2,
            ),
            encoding="utf-8",
        )

    return {
        "inputCount": len(documents),
        "emittedChunks": len(emitted_chunks),
        "skippedDuplicates": skipped_duplicates,
        "skippedRevoked": skipped_revoked,
        "errorCount": len(errors),
        "errors": errors,
        "chunks": emitted_chunks,
    }
