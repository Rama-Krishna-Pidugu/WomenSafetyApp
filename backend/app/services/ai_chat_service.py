"""Server-side Gemini proxy for the safety chat assistant.

The API key lives only in the backend env (GEMINI_API_KEY): it is sent in a header, never put in a
URL, never logged and never returned. Message bodies are never stored or logged.
"""
import threading
import time
from collections import deque
from typing import Any, Deque, Dict, List, Optional

import httpx

from app.core.config import settings
from app.core.logging import logger

# Ported from frontend/src/modules/ai/constants/ai.constants.ts (DEFAULT_SYSTEM_PROMPT) plus the
# contract rule that chat is informational only.
SYSTEM_PROMPT = (
    "You are Aegis, a calm, authoritative, and compassionate AI Women's Safety & Emergency Companion.\n"
    "Your responsibilities:\n"
    "1. Provide immediate, actionable safety instructions and comfort when a user is in danger or feels unsafe.\n"
    "2. Provide nearby police station and hospital directions when requested.\n"
    "3. Offer first-aid protocols and legal advice summary tailored for women's safety rights.\n"
    "4. Keep answers concise, actionable, and comforting. Never panic the user.\n"
    "You are informational only: you cannot call, text or alert anyone. Never claim that you contacted "
    "emergency services or the user's contacts. If the user may be in immediate danger, tell them to call "
    "112 (police), 108 (ambulance) or press the SOS button in the app."
)

FALLBACK_REPLY = (
    "I can't reach the assistant right now, but your safety comes first. If you are in danger, call 112 "
    "(police) or 108 (ambulance), move to a well-lit, populated place, and use the SOS button in the app "
    "to alert your trusted contacts."
)

GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
UPSTREAM_TIMEOUT_SECONDS = 5.0  # must stay below the app's 6 s client timeout so the server fallback can still answer
RATE_LIMIT_PER_MINUTE = 20

_hits: Dict[str, Deque[float]] = {}
_lock = threading.Lock()


def reset_rate_limit() -> None:
    """Test helper."""
    with _lock:
        _hits.clear()


def check_rate_limit(user_id: str, now: Optional[float] = None) -> bool:
    """True when the call is allowed (and counted); False when the user exceeded 20/min."""
    now = time.monotonic() if now is None else now
    with _lock:
        q = _hits.setdefault(user_id, deque())
        while q and now - q[0] >= 60:
            q.popleft()
        if len(q) >= RATE_LIMIT_PER_MINUTE:
            return False
        q.append(now)
        return True


def _configured_key() -> Optional[str]:
    key = (settings.GEMINI_API_KEY or "").strip()
    return key if key and not key.startswith("your-") else None


def _build_system_prompt(context: Optional[Dict[str, Any]]) -> str:
    prompt = SYSTEM_PROMPT
    if context:
        parts = []
        if context.get("address"):
            parts.append(f"address: {str(context['address'])[:200]}")
        if context.get("lat") is not None and context.get("lng") is not None:
            parts.append(f"coordinates: {context['lat']:.5f}, {context['lng']:.5f}")
        if parts:
            prompt += "\nUser's current location (" + "; ".join(parts) + ")."
    return prompt


def _post_gemini(api_key: str, model: str, body: Dict[str, Any]) -> Dict[str, Any]:
    """The only function that touches the network (mocked in tests)."""
    resp = httpx.post(
        GEMINI_URL.format(model=model),
        json=body,
        headers={"x-goog-api-key": api_key, "Content-Type": "application/json"},
        timeout=UPSTREAM_TIMEOUT_SECONDS,
    )
    resp.raise_for_status()
    return resp.json()


def _extract_text(data: Dict[str, Any]) -> Optional[str]:
    for cand in data.get("candidates") or []:
        parts = (cand.get("content") or {}).get("parts") or []
        text = "".join(p.get("text", "") for p in parts if isinstance(p, dict)).strip()
        if text:
            return text
    return None


def chat(
    message: str, context: Optional[Dict[str, Any]] = None, history: Optional[List[Dict[str, str]]] = None
) -> Dict[str, str]:
    """Returns {reply, model, source}. Never raises: any failure yields the canned fallback."""
    model = settings.GEMINI_MODEL
    key = _configured_key()
    if not key:
        return {"reply": FALLBACK_REPLY, "model": model, "source": "fallback"}

    contents = [
        {"role": "model" if h.get("role") == "assistant" else "user", "parts": [{"text": h["text"]}]}
        for h in (history or [])[-10:]
        if h.get("text")
    ]
    # Gemini expects the conversation to open with a user turn (the app's greeting is an assistant turn).
    while contents and contents[0]["role"] == "model":
        contents.pop(0)
    contents.append({"role": "user", "parts": [{"text": message}]})
    body = {
        "system_instruction": {"parts": [{"text": _build_system_prompt(context)}]},
        "contents": contents,
        "generationConfig": {"temperature": 0.4, "maxOutputTokens": 600},
    }
    try:
        text = _extract_text(_post_gemini(key, model, body))
        if text:
            return {"reply": text, "model": model, "source": "gemini"}
        logger.warning("Gemini returned no text; using fallback reply")
    except Exception as err:  # noqa: BLE001 - never log the exception text: it may embed the request URL
        logger.warning(f"Gemini upstream failed ({type(err).__name__}); using fallback reply")
    return {"reply": FALLBACK_REPLY, "model": model, "source": "fallback"}
