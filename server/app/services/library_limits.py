"""Per-record limits shared by the editor and the portable backup formats."""
from typing import Annotated

from pydantic import Field

MAX_CATEGORY_DEPTH = 65  # Root is level one.
MAX_TAGS = 100
MAX_BODY_CHARS = 8 * 1024 * 1024
ID_PATTERN = r"^[A-Za-z0-9_-]+$"

RecordId = Annotated[str, Field(min_length=1, max_length=64, pattern=ID_PATTERN)]
NoteBody = Annotated[str, Field(max_length=MAX_BODY_CHARS)]
NoteTags = Annotated[list[str], Field(max_length=MAX_TAGS)]
