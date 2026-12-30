"""Repository mixin for job deletion and cleanup queries."""

from __future__ import annotations

import json
import uuid
from typing import Any, Sequence

from video_workbench.infra.db import DB_LOCK, now_iso
from video_workbench.infra.process_lease import current_pid, is_pid_alive


def _dump(value: Any) -> str | None:
    if value is None or isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False)


def _lease_stale(owner_pid: Any) -> bool:
    """仅无主（None/<=0）或 owner 进程已不在时才判 stale；本进程活着的任务不算。"""
    if owner_pid is None:
        return True
    try:
        pid = int(owner_pid)
    except (TypeError, ValueError):
        return True
    return pid <= 0 or not is_pid_alive(pid)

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
    """Read/delete and lease-aware lifecycle helpers for wb_job and wb_merge."""

    def job_create(
        self,
        job_id: str,
        job_type: str,
        project_id: str | None = None,
        payload: Any = None,
        *,
        owner_pid: int | None = None,
    ) -> dict[str, Any]:
        pid = current_pid() if owner_pid is None else int(owner_pid)
        self._exec(
            "INSERT INTO wb_job (id, project_id, type, status, stage, progress,"
            " payload_json, attempts, cancel_requested, owner_pid, created_at)"
            " VALUES (?,?,?,'queued',NULL,0,?,0,0,?,?)",
            (job_id, project_id, job_type, _dump(payload), pid, now_iso()),
        )
        return self.job_get(job_id) or {}

    def job_mark_interrupted(self) -> int:
        """只回收无主/本进程/owner 已死的任务，绝不误杀另一存活进程的任务。"""
        with DB_LOCK:
            self._guard()
            rows = self.conn.execute(
                "SELECT id, type, owner_pid,"
                " CASE WHEN type='pipeline.run' THEN result_json END AS result_json"
                " FROM wb_job WHERE status IN ('running','queued')"
            ).fetchall()
            to_mark: list[str] = []
            for row in rows:
                if not _lease_stale(row["owner_pid"]):
                    continue
                if str(row["type"] or "") == "pipeline.run":
                    parsed = _loads_json(row["result_json"])
                    if isinstance(parsed, dict) and parsed.get("waiting_review") is True:
                        continue
                to_mark.append(str(row["id"]))
            if not to_mark:
                return 0
            marks = ",".join("?" for _ in to_mark)
            cur = self.conn.execute(
                f"UPDATE wb_job SET status='failed', error_code='INTERRUPTED',"
                f" error_message='上次退出时这个任务还没跑完（可以重试）', finished_at=?"
                f" WHERE id IN ({marks}) AND status IN ('running','queued')",
                [now_iso(), *to_mark],
            )
            return int(cur.rowcount or 0)

    def active_live_job_ids(self) -> set[str]:
        """返回状态为 running/queued 且 owner_pid 仍存活的 job_id 集合。"""
        rows = self._all(
            "SELECT id, owner_pid FROM wb_job WHERE status IN ('running','queued')"
        )
        return {
            str(row["id"])
            for row in rows
            if int(row.get("owner_pid") or 0) > 0
            and (int(row["owner_pid"]) == current_pid() or is_pid_alive(int(row["owner_pid"])))
        }

    def merge_create(
        self,
        *,
        items: list[Any],
        mode: str,
        preflight: Any = None,
        project_id: str | None = None,
        status: str = "running",
        output_path: str = "",
        owner_pid: int | None = None,
    ) -> dict[str, Any]:
        merge_id = f"mg_{uuid.uuid4().hex[:12]}"
        pid = current_pid() if owner_pid is None else int(owner_pid)
        self._exec(
            "INSERT INTO wb_merge"
            " (id, project_id, items_json, mode, preflight_json, fallback_used,"
            "  output_path, status, error, created_at, owner_pid)"
            " VALUES (?,?,?,?,?,0,?,?,?,?,?)",
            (
                merge_id,
                project_id,
                _dump(items) or "[]",
                mode,
                _dump(preflight),
                output_path,
                status,
                "",
                now_iso(),
                pid,
            ),
        )
        return self.merge_get(merge_id) or {}

    def merge_insert(
        self,
        *,
        items: list[Any],
        mode: str,
        preflight: Any = None,
        project_id: str | None = None,
        status: str = "running",
        output_path: str = "",
        owner_pid: int | None = None,
    ) -> dict[str, Any]:
        return self.merge_create(
            items=items,
            mode=mode,
            preflight=preflight,
            project_id=project_id,
            status=status,
            output_path=output_path,
            owner_pid=owner_pid,
        )

    def merge_mark_interrupted(self) -> int:
        with DB_LOCK:
            rows = self._all("SELECT id, owner_pid FROM wb_merge WHERE status='running'")
            ids = [str(row["id"]) for row in rows if _lease_stale(row["owner_pid"])]
            if not ids:
                return 0
            marks = ",".join("?" for _ in ids)
            cur = self._exec(
                f"UPDATE wb_merge SET status='failed', error=? WHERE id IN ({marks})"
                f" AND status='running'",
                ["上次退出时这次合并还没跑完（可以重新开始）", *ids],
            )
            return int(cur.rowcount or 0)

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
                        f"SELECT id FROM wb_job WHERE id IN ({marks})"
                        " AND status NOT IN ('queued','running')",
                        chunk,
                    ).fetchall()
                    for row in rows:
                        existing.add(str(row["id"]))
                to_delete = [jid for jid in wanted if jid in existing]
                for start in range(0, len(to_delete), _DELETE_CHUNK):
                    chunk = to_delete[start : start + _DELETE_CHUNK]
                    marks = ",".join("?" for _ in chunk)
                    self.conn.execute(
                        f"DELETE FROM wb_job WHERE id IN ({marks})"
                        " AND status NOT IN ('queued','running')",
                        chunk,
                    )
                self.conn.execute("COMMIT")
            except Exception:
                self.conn.execute("ROLLBACK")
                raise
        return to_delete
