"""Small formatting and project upsert helpers for download worker."""
from __future__ import annotations

from typing import Any


def _speed_text(speed: Any) -> str | None:
    try:
        value = float(speed)
    except (TypeError, ValueError):
        return None
    if value <= 0:
        return None
    from ..infra.files import human_bytes

    return f"{human_bytes(value)}/s"


def _eta_text(eta: Any) -> str | None:
    try:
        seconds = int(float(eta))
    except (TypeError, ValueError):
        return None
    if seconds < 0:
        return None
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        return f"{seconds // 60}m{seconds % 60:02d}s"
    return f"{seconds // 3600}h{(seconds % 3600) // 60:02d}m"


def _upsert_project(repo: Any, **fields: Any) -> dict[str, Any]:
    """同一集只该有一个项目。已有就更新目录与状态，没有才新建。"""
    bvid = fields.get("bvid") or ""
    cid = fields.get("cid")
    platform = str(fields.get("platform") or "bilibili").lower()
    external_id = str(fields.get("external_id") or "")
    if platform == "youtube":
        existing = repo.project_find_by_external(platform, external_id) if external_id else None
    else:
        existing = repo.project_find_by_bvid(bvid, cid) if bvid else None
    if existing:
        repo.project_update(
            existing["id"],
            title=fields.get("title") or existing.get("title"),
            platform=fields.get("platform") or existing.get("platform") or "bilibili",
            external_id=fields.get("external_id") or existing.get("external_id"),
            source_url=fields.get("source_url") or existing.get("source_url"),
            # 老项目这一列是 NULL，重新下载一次就把 aid 补回来
            aid=fields.get("aid") or existing.get("aid"),
            root_dir=fields.get("root_dir") or existing.get("root_dir"),
            status=fields.get("status") or existing.get("status"),
            # 只在这次真的带了序号时才写：从单集链接重下同一集时 payload 没有
            # collection_index，写成 NULL 会把老项目在合集里的位置抹掉。
            collection_index=(
                fields["collection_index"]
                if fields.get("collection_index") is not None
                else existing.get("collection_index")
            ),
            error=None,
        )
        return repo.project_get(existing["id"]) or existing
    return repo.project_create(**fields)
