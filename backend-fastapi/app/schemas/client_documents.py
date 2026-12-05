"""Request shapes of the document routes."""
from __future__ import annotations

from typing import Annotated, Literal, Optional

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, StringConstraints

from app.utils.validation import IsoDate, Uuid

DocType = Literal["agreement", "quotation", "po", "certificate", "id_copy", "report", "other"]
_blank = BeforeValidator(lambda v: None if isinstance(v, str) and not v.strip() else v)
Short = Annotated[Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]], _blank]
Long = Annotated[Optional[Annotated[str, StringConstraints(strip_whitespace=True, max_length=2000)]], _blank]
Date = Annotated[Optional[IsoDate], _blank]
FileName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class _Details(_Strict):
    type: DocType = "other"
    checklistName: Short = None
    issueDate: Date = None
    expiryDate: Date = None
    notes: Long = None


class UploadQ(_Details):
    clientId: Uuid
    subscriptionId: Annotated[Optional[Uuid], _blank] = None
    title: Short = None
    fileName: FileName


class UpdateBody(_Details):
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class ListQ(BaseModel):
    clientId: Optional[Uuid] = None
    subscriptionId: Optional[Uuid] = None


class ReplaceQ(BaseModel):
    fileName: FileName


class FileQ(BaseModel):
    disposition: Literal["inline", "attachment"] = "attachment"
    version: Optional[Annotated[int, Field(ge=1)]] = None


class EmailBody(_Strict):
    documentIds: Annotated[list[Uuid], Field(min_length=1, max_length=10)]
    subject: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=250)]
    message: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=4000)]
