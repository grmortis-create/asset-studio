"""Claude Code skills — list + enable/disable from the UI."""
from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from .. import skills

router = APIRouter(prefix="/api/skills", tags=["skills"])


@router.get("")
def list_skills(project_id: str = ""):
    return {"skills": skills.list_skills(project_id)}


class ToggleBody(BaseModel):
    enabled: bool


@router.post("/{skill_id}")
def toggle(skill_id: str, body: ToggleBody):
    return skills.set_skill(skill_id, body.enabled)
