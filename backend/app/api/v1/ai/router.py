from fastapi import APIRouter, Depends, HTTPException, Request

from app.core.security import get_current_firebase_uid
from app.schemas.ai import ChatRequest, ChatResponse
from app.services import ai_chat_service
from app.services.system_log import MODULE_AI, client_ip, log_event

router = APIRouter(prefix="/ai", tags=["AI Risk & Threat Detection Module"])


@router.post("/chat", response_model=ChatResponse)
def chat(payload: ChatRequest, request: Request, uid: str = Depends(get_current_firebase_uid)):
    """Gemini proxy. Informational only: never notifies contacts or emergency services."""
    if not ai_chat_service.check_rate_limit(uid):
        raise HTTPException(status_code=429, detail="Too many messages. Please wait a moment.", headers={"Retry-After": "60"})
    result = ai_chat_service.chat(
        payload.message,
        payload.context.model_dump(exclude_none=True) if payload.context else None,
        [h.model_dump() for h in payload.history],
    )
    log_event(
        MODULE_AI, "AI_CHAT", user_id=uid, ip=client_ip(request),
        data={"message_length": len(payload.message), "source": result["source"]},
    )
    return ChatResponse(**result)
