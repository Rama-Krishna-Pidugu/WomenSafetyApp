import uuid
from datetime import datetime
from sqlalchemy import Column, String, Integer, Text, DateTime, JSON
from app.db.base import Base


class FakeCallLog(Base):
    """Activity log for simulated fake call events (Module 8)."""
    __tablename__ = "fake_call_logs"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id = Column(String(128), nullable=False, index=True)
    session_id = Column(String(128), nullable=False, index=True)
    event_type = Column(String(64), nullable=False, index=True)
    caller_name = Column(String(128), nullable=False)
    delay_seconds = Column(Integer, nullable=True)
    status = Column(String(32), nullable=False, default="success")
    error_details = Column(Text, nullable=True)
    metadata_ = Column("metadata", JSON, nullable=False, default=dict)
    occurred_at = Column(DateTime, default=datetime.utcnow, nullable=False, index=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
