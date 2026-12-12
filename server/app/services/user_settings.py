from __future__ import annotations

from datetime import datetime

from sqlalchemy import select

from app.models.db import UserSettings


def settings_to_dict(settings: UserSettings) -> dict:
    return {
        "memoryEnabled": bool(settings.memory_enabled),
        "preferences": settings.preferences or {},
        "createdAt": settings.created_at.isoformat() if settings.created_at else None,
        "updatedAt": settings.updated_at.isoformat() if settings.updated_at else None,
    }


async def get_or_create_user_settings(session, user_id: str) -> UserSettings:
    result = await session.execute(select(UserSettings).where(UserSettings.user_id == user_id).execution_options(populate_existing=True))
    settings = result.scalar_one_or_none()
    if settings is not None:
        return settings

    if session.get_bind().dialect.name == "sqlite":
        from sqlalchemy.dialects.sqlite import insert
    else:
        from sqlalchemy.dialects.postgresql import insert
    now = datetime.utcnow()
    stmt = insert(UserSettings).values(user_id=user_id, memory_enabled=True, preferences={},
                                       created_at=now, updated_at=now)
    await session.execute(stmt.on_conflict_do_nothing(index_elements=[UserSettings.user_id]))
    return (await session.scalars(select(UserSettings).filter_by(user_id=user_id)
                                  .execution_options(populate_existing=True))).one()


async def is_user_memory_enabled(session, user_id: str) -> bool:
    settings = await get_or_create_user_settings(session, user_id)
    return bool(settings.memory_enabled)


async def update_user_memory_enabled(session, user_id: str, enabled: bool) -> UserSettings:
    from app.memory.control import lock_owner, save_control
    await lock_owner(session, user_id)
    settings = await get_or_create_user_settings(session, user_id)
    if bool(settings.memory_enabled) != bool(enabled):
        state = dict((settings.preferences or {}).get("memoryControl") or {})
        state["contextSince"] = datetime.utcnow().isoformat()
        state["generation"] = int(state.get("generation", 0)) + 1
        save_control(settings, state)
    settings.memory_enabled = bool(enabled)
    settings.updated_at = datetime.utcnow()
    await session.flush()
    return settings
