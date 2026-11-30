"""The data that moves between stages. Every stage takes and returns these models, so a bad LLM answer fails validation here
(and is retried) instead of corrupting a plan or a lead."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

UseCase = Literal["company_leads", "decision_makers", "buyer_requirements", "general_research"]
ColumnType = Literal["text", "url", "number", "date", "email", "boolean", "list"]


class _Model(BaseModel):
    model_config = ConfigDict(extra="ignore", str_strip_whitespace=True)


class BriefSpec(_Model):
    use_case: UseCase
    user_profile: str = ""
    offer: str = ""
    goal: str = ""
    geography: list[str] = Field(default_factory=list)
    filters: list[str] = Field(default_factory=list)
    exclusions: list[str] = Field(default_factory=list)
    # Things the brief leaves open. Only the ones that would change the plan become questions.
    unknowns: list[str] = Field(default_factory=list)


class Segment(_Model):
    id: str
    name: str
    reason: str
    rank: int = 1
    accepted: bool = True


class ICP(_Model):
    summary: str
    industries: list[str] = Field(default_factory=list)
    company_size: str = ""
    geography: list[str] = Field(default_factory=list)
    buyer_roles: list[str] = Field(default_factory=list)
    signals: list[str] = Field(default_factory=list)
    exclusions: list[str] = Field(default_factory=list)


class ProfileResult(_Model):
    icp: ICP
    segments: list[Segment] = Field(min_length=1, max_length=12)


class Question(_Model):
    question: str
    why: str = ""
    options: list[str] = Field(default_factory=list)

    @field_validator("options", mode="before")
    @classmethod
    def _few_options(cls, v: Any) -> Any:
        return v[:6] if isinstance(v, list) else v


class QuestionSet(_Model):
    questions: list[Question] = Field(default_factory=list)

    @field_validator("questions", mode="before")
    @classmethod
    def _at_most_three(cls, v: Any) -> Any:
        # A model that returns too many is not wrong enough to retry: keep the most important (first) three.
        return v[:3] if isinstance(v, list) else v


class Column(_Model):
    key: str = Field(pattern=r"^[a-z][a-z0-9_]{0,39}$")
    label: str
    type: ColumnType = "text"
    description: str = ""
    required: bool = False
    # Contact details for an individual are never read off web pages: they come from an enrichment provider only.
    from_enrichment: bool = False

    @field_validator("label")
    @classmethod
    def _label(cls, v: str) -> str:
        if not v:
            raise ValueError("label is empty")
        return v[:60]


class SourceStrategy(_Model):
    approach: str
    source_types: list[str] = Field(default_factory=list)
    directories: list[str] = Field(default_factory=list)
    include_domains: list[str] = Field(default_factory=list)
    exclude_domains: list[str] = Field(default_factory=list)
    notes: str = ""


class Plan(_Model):
    use_case: UseCase
    summary: str
    icp: ICP
    segments: list[Segment]
    columns: list[Column] = Field(min_length=1, max_length=20)
    queries: list[str] = Field(min_length=1, max_length=30)
    source_strategy: SourceStrategy
    page_budget: int
    target_leads: int
    expected_leads: int
    estimated_credits: int
    geography: list[str] = Field(default_factory=list)
    assumptions: list[str] = Field(default_factory=list)


class PlanDraft(_Model):
    """What the model writes for a plan: everything except the numbers, which the engine computes from the settings."""

    summary: str
    columns: list[Column] = Field(min_length=1, max_length=20)
    queries: list[str] = Field(min_length=1, max_length=30)
    source_strategy: SourceStrategy
    assumptions: list[str] = Field(default_factory=list)


class FieldValue(_Model):
    """One cell of a lead: the value, where it was read, the words that show it, and how sure we are."""

    value: Any = None
    source_url: str | None = None
    evidence: str | None = None
    confidence: float = Field(default=0.0, ge=0.0, le=1.0)


class LeadRecord(_Model):
    fields: dict[str, FieldValue]
