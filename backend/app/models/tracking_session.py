from sqlalchemy import Column, Float, Integer, String, Boolean, Index

from app.db.base import Base


class TrackingSession(Base):
    """A live location sharing session that viewers can follow over the internet."""

    __tablename__ = "tracking_sessions"

    session_id = Column(String(64), primary_key=True)
    user_id = Column(String(64), nullable=False, default="usr_default")
    user_name = Column(String(128), nullable=False, default="Aegis User")

    current_lat = Column(Float, nullable=True)
    current_lng = Column(Float, nullable=True)

    destination_name = Column(String(128), nullable=False, default="Safe Destination")
    destination_lat = Column(Float, nullable=True)
    destination_lng = Column(Float, nullable=True)

    distance_remaining_km = Column(Float, nullable=False, default=0.0)
    eta_minutes = Column(Integer, nullable=False, default=0)
    battery_level = Column(Integer, nullable=False, default=100)

    point_count = Column(Integer, nullable=False, default=0)
    started_at = Column(String(32), nullable=False)
    last_updated_at = Column(String(32), nullable=False)
    is_active = Column(Boolean, nullable=False, default=True)
    # True when this session was opened by an SOS trigger: viewers of the
    # public tracking page must see that an emergency is in progress.
    is_sos = Column(Boolean, nullable=False, default=False, server_default="0")


class TrackingPoint(Base):
    """Trail point for a tracking session (used to draw the route on the map)."""

    __tablename__ = "tracking_points"

    id = Column(Integer, primary_key=True, autoincrement=True)
    session_id = Column(String(64), nullable=False, index=True)
    lat = Column(Float, nullable=False)
    lng = Column(Float, nullable=False)
    accuracy = Column(Float, nullable=True)
    recorded_at = Column(String(32), nullable=False)


Index("ix_tracking_points_session_recorded", TrackingPoint.session_id, TrackingPoint.id)
