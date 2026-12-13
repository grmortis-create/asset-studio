"""Claude Code skills — list + enable/disable from the UI."""
from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from .. import skills

router = APIRouter(prefix="/api/skills", tags=["skills"])


@router.get("")
def list_skills(project_id: str = "", cwd: str = ""):
    if cwd:
        from ..workspace import _check_browse
        from .workspace import _guard
        cwd = str(_guard(_check_browse, cwd))
    return {"skills": skills.list_skills(project_id, cwd=cwd)}


class ToggleBody(BaseModel):
    enabled: bool


@router.post("/{skill_id}")
def toggle(skill_id: str, body: ToggleBody):
    return skills.set_skill(skill_id, body.enabled)
