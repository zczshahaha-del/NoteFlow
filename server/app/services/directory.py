"""Serialize structural changes before reading edges, never while calling providers."""
from sqlalchemy import text


async def lock_directory(session, user_id: str) -> None:
    # PostgreSQL releases this lock at commit/rollback. Ordinary body edits
    # don't change the graph and keep using their per-note row lock.
    if session.bind.dialect.name == "postgresql":
        await session.execute(text(
            "SELECT pg_advisory_xact_lock(hashtextextended(:owner, 0))"
        ), {"owner": "noteflow:directory:" + user_id})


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
