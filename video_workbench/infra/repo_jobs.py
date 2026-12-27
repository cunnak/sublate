"""Repository mixin for job deletion and cleanup queries."""

from __future__ import annotations

import json
from typing import Any, Sequence

from video_workbench.infra.db import DB_LOCK

_DELETE_CHUNK = 500


def _loads_json(value: Any) -> Any:
    if value is None or value == "" or value == "null":
        return None
    if not isinstance(value, str):
        return value
    stripped = value.strip()
    if not stripped or stripped == "null":
        return None
    if stripped == "[]":
        return []
    if stripped == "{}":
        return {}
    try:
        return json.loads(stripped)
    except (TypeError, ValueError):
        return value


def _unpack_cleanup_row(row: dict[str, Any]) -> dict[str, Any]:
    out = dict(row)
    out["payload"] = _loads_json(out.pop("payload_json", None))
    out["result"] = _loads_json(out.pop("result_json", None))
    return out


class RepoJobsMixin:
    """Read/delete helpers for ``wb_job`` lifecycle cleanup (never touches disk files)."""

    def job_get_many(self, ids: Sequence[str]) -> list[dict[str, Any]]:
        wanted = list(dict.fromkeys(str(i) for i in ids if str(i).strip()))
        if not wanted:
            return []
        found: dict[str, dict[str, Any]] = {}
        for start in range(0, len(wanted), _DELETE_CHUNK):
            chunk = wanted[start : start + _DELETE_CHUNK]
            marks = ",".join("?" for _ in chunk)
            rows = self._all(
                f"SELECT id, project_id, type, status, payload_json, result_json"
                f" FROM wb_job WHERE id IN ({marks})",
                chunk,
            )
            for row in rows:
                unpacked = _unpack_cleanup_row(row)
                found[str(unpacked["id"])] = unpacked
        return [found[jid] for jid in wanted if jid in found]

    def job_find_children_by_pipeline(self, pipeline_id: str) -> list[dict[str, Any]]:
        target = str(pipeline_id or "").strip()
        if not target:
            return []
        rows = self._all(
            "SELECT id, project_id, type, status, payload_json, result_json"
            " FROM wb_job WHERE id != ? AND payload_json LIKE ?",
            (target, f"%{target}%"),
        )
        matched: list[dict[str, Any]] = []
        for row in rows:
            unpacked = _unpack_cleanup_row(row)
            payload = unpacked.get("payload")
            if isinstance(payload, dict) and str(payload.get("pipeline_id") or "").strip() == target:
                matched.append(unpacked)
        return matched

    def job_all_cleanup_rows(self) -> list[dict[str, Any]]:
        rows = self._all(
            "SELECT id, project_id, type, status, payload_json, result_json"
            " FROM wb_job ORDER BY created_at DESC, id DESC"
        )
        return [_unpack_cleanup_row(row) for row in rows]

    def job_list_pipelines_cleanup(self) -> list[dict[str, Any]]:
        rows = self._all(
            "SELECT id, project_id, type, status, payload_json, result_json"
            " FROM wb_job WHERE type='pipeline.run'"
        )
        return [_unpack_cleanup_row(row) for row in rows]

    def job_delete_many(self, ids: Sequence[str]) -> list[str]:
        """Delete ``wb_job`` rows in a single transaction and return actually deleted IDs."""
        wanted = list(dict.fromkeys(str(i) for i in ids if str(i).strip()))
        if not wanted:
            return []
        with DB_LOCK:
            self._guard()
            self.conn.execute("BEGIN IMMEDIATE")
            try:
                existing: set[str] = set()
                for start in range(0, len(wanted), _DELETE_CHUNK):
                    chunk = wanted[start : start + _DELETE_CHUNK]
                    marks = ",".join("?" for _ in chunk)
                    rows = self.conn.execute(
                        f"SELECT id FROM wb_job WHERE id IN ({marks})",
                        chunk,
                    ).fetchall()
                    for row in rows:
                        existing.add(str(row["id"]))
                to_delete = [jid for jid in wanted if jid in existing]
                for start in range(0, len(to_delete), _DELETE_CHUNK):
                    chunk = to_delete[start : start + _DELETE_CHUNK]
                    marks = ",".join("?" for _ in chunk)
                    self.conn.execute(f"DELETE FROM wb_job WHERE id IN ({marks})", chunk)
                self.conn.execute("COMMIT")
            except Exception:
                self.conn.execute("ROLLBACK")
                raise
        return to_delete
