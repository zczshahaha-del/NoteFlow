"""Translate private attempt documents at the provider boundary."""
from dataclasses import replace


class Documents:
    def __init__(self, engine):
        self.provider = engine
        self.refs = {}
        self.ids = {}

    def bind(self, sources):
        self.ids = {s.id: s.engine_document_id for s in sources.values() if getattr(s, "engine_document_id", None)}
        self.refs = {v: k for k, v in self.ids.items()}

    def __getattr__(self, name):
        return getattr(self.provider, name)

    def logical(self, fact):
        if fact.source_id in self.refs:
            return replace(fact, source_id=self.refs[fact.source_id])
        return fact

    async def get(self, owner, key):
        return self.logical(await self.provider.get(owner, key))

    async def recall(self, owner, query):
        return [self.logical(fact) for fact in await self.provider.recall(owner, query)]

    async def list(self, owner, **filters):
        key = filters.get("source_id")
        if key in self.ids:
            filters["source_id"] = self.ids[key]
        return [self.logical(fact) for fact in await self.provider.list(owner, **filters)]
