"""Signed keyset cursors with transactional versions and a legacy digest fallback."""
import base64
import hashlib
import hmac
import json
from datetime import datetime

from app.config import cfg
from app.services.directory import visible_parents


class SnapshotChanged(Exception):
    pass


def digest(rows):
    return hashlib.sha256(json.dumps(rows, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


def signature(binding, payload):
    return hmac.digest(cfg.JWT_SECRET.encode(), json.dumps(binding).encode() + payload, "sha256")


def encode(binding, last, snapshot):
    data = json.dumps([last, snapshot]).encode()
    return base64.urlsafe_b64encode(signature(binding, data) + data).decode()


def decode(binding, token):
    raw = base64.b64decode(token, altchars=b"-_", validate=True)
    if not hmac.compare_digest(signature(binding, raw[32:]), raw[:32]):
        raise ValueError("invalid cursor")
    keys, snapshot = json.loads(raw[32:])
    keys[-2] = datetime.fromisoformat(keys[-2])
    return keys, snapshot


async def page(repo, owner, scope, limit, cursor, include_content, note_out, category_out, catalog_version=None):
    binding = [owner, scope, limit, include_content]
    if catalog_version is not None:
        binding.append("catalog-v2")
    after, original = decode(binding, cursor) if cursor else (None, None)
    version = original
    if catalog_version is not None:
        version = await repo.catalog_version(owner)
        # The category read, all page cursors and this page must share a revision.
        # Trash has no categories and can start from the current revision.
        if (version is None or (original and original != version)
                or (catalog_version != version and not (scope == "trash" and catalog_version == "current"))):
            raise SnapshotChanged()
    rows = await repo.list(owner, scope=scope, after=after, limit=limit + 1, include_content=include_content)
    more = len(rows) > limit
    rows = rows[:limit]
    if catalog_version is None and (not cursor or not more):
        catalog = rows if not cursor and not more else await repo.list(owner, scope=scope, include_content=False)
        categories = await repo.list_categories(owner) if scope == "active" else []
        parents, _ = visible_parents(categories)
        version = digest([[{**category_out(c), "parentId": parents[c.id]} for c in categories],
                          [note_out(n, include_content=False) for n in catalog]])
        if original and original != version:
            raise SnapshotChanged()
    token = None
    if more:
        n = rows[-1]
        keys = ([n.deleted_at.isoformat(), n.id] if scope == "trash"
                else [n.is_pinned, n.updated_at.isoformat(), n.id])
        token = encode(binding, keys, version)
    return dict(notes=[note_out(n, include_content=include_content) for n in rows],
                nextCursor=token, snapshotVersion=version)
