"""Serialize structural changes before reading edges, never while calling providers."""
from sqlalchemy import select, text

from app.models.db import NoteCategory
from app.services.library_limits import MAX_CATEGORY_DEPTH


async def lock_directory(session, user_id: str) -> None:
    # PostgreSQL releases this lock at commit/rollback. Ordinary body edits
    # don't change the graph and keep using their per-note row lock.
    if session.bind.dialect.name == "postgresql":
        await session.execute(text(
            "SELECT pg_advisory_xact_lock(hashtextextended(:owner, 0))"
        ), {"owner": "noteflow:directory:" + user_id})


async def fits_category_depth(session, user_id: str, parent_id: str, moving_id: str | None = None) -> bool:
    """Call under the directory lock. Backups also include deleted descendants."""
    edges = await session.execute(select(NoteCategory.id, NoteCategory.parent_id)
                                  .where(NoteCategory.user_id == user_id))
    parents = dict(edges.all())
    depth = 0
    while parent_id:
        depth += 1
        if depth >= MAX_CATEGORY_DEPTH or parent_id == moving_id:
            return False
        parent_id = parents.get(parent_id)
    if not moving_id:
        return True
    children = {}
    for child, parent in parents.items():
        children.setdefault(parent, []).append(child)
    level = [moving_id]
    while level:
        depth += 1
        if depth > MAX_CATEGORY_DEPTH:
            return False
        level = [child for parent in level for child in children.get(parent, ())]
    return True


def visible_parents(rows):
    """Non-mutating repair preview. Detach one deterministic edge per cycle."""
    by_id = {r.id: r for r in rows}
    parents = {r.id: r.parent_id for r in rows}
    reasons = {}
    for row in rows:
        if row.parent_id is None:
            continue
        parent = by_id.get(row.parent_id)
        if not parent or (not row.deleted_at and parent.deleted_at):
            parents[row.id] = None
            reasons[row.id] = "missing_parent"

    visited = set()
    for start in parents:
        chain = {}
        node = start
        while node is not None and node not in visited:
            if node in chain:
                root = min(list(chain)[chain[node]:])
                parents[root] = None
                reasons[root] = "cycle"
                break
            chain[node] = len(chain)
            node = parents[node]
        visited.update(chain)
    return parents, [{"id": key, "parentId": None, "reason": reasons[key]} for key in sorted(reasons)]
