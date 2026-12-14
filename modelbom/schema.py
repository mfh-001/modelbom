"""The shape of one calendar entry.

Every entry must point back to the provider page it came from. If a value is
not on that page, it stays empty. We never fill gaps with guesses.
"""

from __future__ import annotations

import datetime as dt
from enum import Enum

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_validator


class Status(str, Enum):
    active = "active"            # no retirement announced
    legacy = "legacy"            # provider says it will be retired, date may or may not be set
    deprecated = "deprecated"    # retirement announced, still callable
    rerouted = "rerouted"        # calls still succeed but go to a different model
    retired = "retired"          # calls fail


class DateKind(str, Enum):
    exact = "exact"              # the provider gives a fixed date
    not_before = "not_before"    # "not sooner than", the earliest possible date
    none = "none"                # no date announced


class Source(BaseModel):
    model_config = ConfigDict(extra="forbid")

    url: HttpUrl
    retrieved_at: dt.datetime
    snapshot: str = Field(description="file under data/sources with the extracted table rows")
    snapshot_sha256: str
    table: str = Field(description="which table on the page, e.g. 'Upcoming deprecations'")
    row: str = Field(description="the source row exactly as extracted, tab separated")
    row_continues: str | None = Field(
        default=None,
        description="when cells span several rows on the page, the row those shared cells come from",
    )


class Entry(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(description="stable key: provider/model_id[@scope]")
    provider: str
    platform: str = Field(description="where the date applies, e.g. 'OpenAI API' or 'Amazon Bedrock'")
    model_id: str = Field(description="the exact string you would put in code")
    model_version: str | None = None
    status: Status
    shutdown_date: dt.date | None = None
    shutdown_date_kind: DateKind
    notice_date: dt.date | None = None
    replacement: str | None = None
    after_shutdown: str | None = Field(
        default=None,
        description="what happens to calls after the date, only when the source says so",
    )
    scope: str | None = Field(default=None, description="regions or deployment types the date covers")
    notes: list[str] = Field(default_factory=list)
    source: Source

    @model_validator(mode="after")
    def date_matches_kind(self) -> "Entry":
        if self.shutdown_date_kind == DateKind.none and self.shutdown_date is not None:
            raise ValueError(f"{self.id}: has a date but kind is 'none'")
        if self.shutdown_date_kind != DateKind.none and self.shutdown_date is None:
            raise ValueError(f"{self.id}: kind is {self.shutdown_date_kind.value} but no date")
        if self.status == Status.retired and self.shutdown_date is None:
            raise ValueError(f"{self.id}: retired entries need a shutdown date")
        return self


class Calendar(BaseModel):
    model_config = ConfigDict(extra="forbid")

    generated_at: dt.datetime
    sources: list[dict]
    entries: list[Entry]
