r"""桌面双轨打包验收：把「package:dir 真能产出可运行壳」变成一条可复跑的命令。

    .venv/Scripts/python.exe scripts/accept_desktop_package.py

做六类检查（任何一条 FAIL 就 rc=1）：

1. 打包配置冻结面：appId / productName / asar / files 覆盖 dist、dist-electron、
   assets/fonts / extraResources 挂 sidecar / Windows nsis + dir 双目标 /
   package.json 的 package:dir 命令存在；
2. 真跑 npm run package:dir（内部先 build 再 electron-builder --win --dir），
   检查退出码与 desktop/release/win-unpacked/VideoWorkbench.exe 产物清单
   （app.asar 内容用 @electron/asar 列，job-object.ps1 必须在 asarUnpack 里）；
3. 用隔离配置拉起打包态 VideoWorkbench.exe --package-probe：真窗、真 preload、
   真 RPC app.info + app.desktop_prefs.get/put 往返、真 wb-media:// 206 Range
   与越权 403；四个安全开关从 webContents 实际取值；
4. 运行期间采样本进程树，断言零新增 TCP LISTENING；
5. 退出后断言 sidecar 与 Job Object helper 无孤儿；
6. 六份真实用户配置/数据文件的 sha256 前后逐字相同（隔离配置只写临时区；
   旧文件允许 ABSENT，绝不假设 .video-workbench/config.yaml 必须存在）。

读数落系统临时区（wb-desktop-accept.json），不进仓库；打包产物本来就由
desktop/.gitignore 的 release/ 与 dist* 挡在版本库外。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
DESKTOP = REPO / "desktop"
OUT = Path(tempfile.gettempdir()).resolve() / "wb-desktop-accept.json"
UNPACKED = DESKTOP / "release" / "win-unpacked"
EXE = UNPACKED / "VideoWorkbench.exe"

# 六份真实用户配置/数据文件：验收前后必须逐字相同。顺序固定，报告里按这个顺序列出。
# sha256() 对不存在的文件返回 "ABSENT"：旧文件可能从未建过，.video-workbench/config.yaml
# 尤其不能假设存在；新增的 workbench.json/wb.db/key.bin 是单文件配置的落点，同样容错。
CONFIG_FILES = (
    Path.home() / ".bili-scribe" / "config.yaml",
    Path.home() / ".bili-scribe" / "workbench.json",
    Path.home() / ".video-workbench" / "config.yaml",
    Path.home() / ".video-workbench" / "workbench.json",
    Path.home() / ".video-workbench" / "wb.db",
    Path.home() / ".video-workbench" / "key.bin",
)

EXPECTED_APP_ID = "com.videoworkbench.desktop"
EXPECTED_PRODUCT = "VideoWorkbench"
# 打包态探针必须走 resources/sidecar 内的真实 sidecar；不在这里注入 Python 覆盖。


def sha256(path: Path) -> str:
    if not path.is_file():
        return "ABSENT"
    return hashlib.sha256(path.read_bytes()).hexdigest()[:16]


def configs() -> dict[str, str]:
    return {str(path): sha256(path) for path in CONFIG_FILES}


def run(cmd: list[str], cwd: Path, timeout: int = 1200) -> subprocess.CompletedProcess:
    env = dict(os.environ)
    # dsh/agent 壳会全局导出 ELECTRON_RUN_AS_NODE=1；Electron 会退化成纯 Node，
    # 连 --smoke 都会被当成 node 选项报 "bad option"。这里必须清掉。
    env.pop("ELECTRON_RUN_AS_NODE", None)
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


def tail(text: str, lines: int = 25) -> str:
    rows = (text or "").strip().splitlines()
    # electron-builder 的 duplicate dependency 列表能有上万字符；报告里只留短行。
    rows = [row if len(row) <= 240 else row[:237] + "..." for row in rows[-lines:]]
    return "\n".join(rows)


def list_asar(asar_path: Path) -> tuple[int, list[str], str]:
    """用项目内 @electron/asar 列 asar 条目；不引入新依赖。"""
    cli = DESKTOP / "node_modules" / "@electron" / "asar" / "bin" / "asar.js"
    if not cli.is_file():
        return 1, [], f"asar cli not found: {cli}"
    proc = subprocess.run(
        ["node", str(cli), "list", str(asar_path)],
        cwd=str(DESKTOP),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=120,
    )
    entries = [
        row.strip().replace("\\", "/") for row in (proc.stdout or "").splitlines() if row.strip()
    ]
    return proc.returncode, entries, tail(proc.stderr, 10)


def listening_ports() -> dict[int, set[int]]:
    """返回 {pid: {port,...}}，只统计 TCP LISTENING。"""
    try:
        proc = subprocess.run(
            ["netstat", "-ano"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
    except OSError:
        return {}
    out: dict[int, set[int]] = {}
    for line in (proc.stdout or "").splitlines():
        match = re.match(r"^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$", line, re.IGNORECASE)
        if not match:
            continue
        port, pid = int(match.group(1)), int(match.group(2))
        out.setdefault(pid, set()).add(port)
    return out


def process_tree(root_pid: int) -> set[int]:
    """尽量取整棵进程树；psutil 不可用时退化为根进程。"""
    pids = {root_pid}
    try:
        import psutil  # type: ignore

        proc = psutil.Process(root_pid)
        pids.update(child.pid for child in proc.children(recursive=True))
    except Exception:
        pass
    return pids


def pid_alive(pid: int | None) -> bool:
    if not pid:
        return False
    try:
        import psutil  # type: ignore

        return psutil.pid_exists(int(pid))
    except Exception:
        proc = subprocess.run(
            ["tasklist", "/FI", f"PID eq {int(pid)}", "/NH"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=20,
        )
        return str(int(pid)) in (proc.stdout or "")


def make_video(directory: Path) -> Path:
    """生成一个 1 秒黑帧 mp4 供 wb-media Range 使用；没有 ffmpeg 就退化成普通文件。"""
    target = directory / "package-probe.mp4"
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        proc = subprocess.run(
            [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=black:s=320x180:d=1",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                str(target),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=120,
        )
        if proc.returncode == 0 and target.is_file() and target.stat().st_size >= 4096:
            return target
    target.write_bytes(bytes(range(256)) * 64)
    return target


def main() -> int:
    # 控制台默认 GBK 时，中文检查名与 electron-builder 的 • 项目符号会直接抛
    # UnicodeEncodeError；验收脚本自己先把标准输出切到 UTF-8 替换模式。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    checks: list[dict] = []
    before = configs()
    started = time.strftime("%Y-%m-%dT%H:%M:%S")

    def check(name: str, ok: bool, note: str = "") -> None:
        checks.append({"name": name, "ok": bool(ok), "note": note})
        print(("PASS " if ok else "FAIL ") + name + ("  " + note if note else ""), flush=True)

    # ---------------------------------------------------------------- 配置面
    builder = (DESKTOP / "electron-builder.yml").read_text(encoding="utf-8")
    package = json.loads((DESKTOP / "package.json").read_text(encoding="utf-8"))
    check("electron-builder appId", f"appId: {EXPECTED_APP_ID}" in builder)
    check("electron-builder productName", f"productName: {EXPECTED_PRODUCT}" in builder)
    check(
        "electron-builder asar: true",
        re.search(r"^asar:\s*true\s*$", builder, re.MULTILINE) is not None,
    )
    for pattern in (
        "dist/**",
        "dist-electron/**",
        "electron/job-object.ps1",
        "assets/fonts/**",
        "package.json",
    ):
        check(f"files 覆盖 {pattern}", pattern in builder)
    check(
        "files 不再打包 electron/**/*",
        "electron/**/*" not in builder,
    )
    check(
        "extraResources 映射 THIRD_PARTY_NOTICES.md 与 LICENSE",
        "../THIRD_PARTY_NOTICES.md" in builder and "../LICENSE" in builder,
    )
    check(
        "extraResources 挂 sidecar 目录",
        "extraResources:" in builder and re.search(r"to:\s*sidecar\b", builder) is not None,
    )
    win_block = builder.split("win:", 1)[1] if "win:" in builder else ""
    check("Windows 双目标 nsis + dir", "- nsis" in win_block and "- dir" in win_block)
    package_dir = package.get("scripts", {}).get("package:dir", "")
    check(
        "package:dir 命令存在",
        bool(package_dir)
        and "npm run build" in package_dir
        and "electron-builder --win --dir" in package_dir,
    )
    source_sidecar = DESKTOP / "sidecar" / "VideoWorkbenchSidecar.exe"
    check(
        "desktop/sidecar/VideoWorkbenchSidecar.exe 存在",
        source_sidecar.is_file(),
        f"{source_sidecar.stat().st_size} B" if source_sidecar.is_file() else str(source_sidecar),
    )
    gitignore = (DESKTOP / ".gitignore").read_text(encoding="utf-8")
    check(
        ".gitignore 忽略 release/ 与 dist*",
        all(line.strip() in gitignore for line in ("release/", "dist/", "dist-electron/")),
    )
    check(".gitignore 忽略 sidecar/", "sidecar/" in gitignore)

    # ---------------------------------------------------------------- 真打包
    print(".... npm run package:dir（可能数分钟）", flush=True)
    build = run(["cmd", "/c", "npm run package:dir"], DESKTOP, timeout=1800)
    check(
        "npm run package:dir 退出码 0",
        build.returncode == 0,
        f"exit={build.returncode}; {tail((build.stdout or '') + chr(10) + (build.stderr or ''), 18)}",
    )

    artifacts: dict[str, object] = {}
    if not EXE.is_file():
        check("VideoWorkbench.exe 产物存在", False, str(EXE))
        artifacts = {"root": str(UNPACKED), "exe": None}
    else:
        check("VideoWorkbench.exe 产物存在", True, f"{EXE.stat().st_size} B")
        resources = UNPACKED / "resources"
        asar = resources / "app.asar"
        check(
            "resources/app.asar 存在",
            asar.is_file(),
            f"{asar.stat().st_size if asar.is_file() else 0} B",
        )
        unpacked_script = resources / "app.asar.unpacked" / "electron" / "job-object.ps1"
        check(
            "app.asar.unpacked/electron/job-object.ps1 存在",
            unpacked_script.is_file(),
            str(unpacked_script),
        )
        if asar.is_file():
            rc, entries, err = list_asar(asar)
            wanted = [
                "/dist/index.html",
                "/dist-electron/electron/main.js",
                "/assets/fonts/MiSans-Regular.woff2",
                "/electron/job-object.ps1",
            ]
            missing = [item for item in wanted if item not in entries]
            check(
                "app.asar 含 dist / dist-electron / MiSans 字体 / electron/job-object.ps1",
                rc == 0 and not missing,
                ("asar rc=" + str(rc) + " " + err if rc else "")
                + (("缺 " + "、".join(missing)) if missing else ""),
            )
            notice = resources / "THIRD_PARTY_NOTICES.md"
            license_file = resources / "LICENSE"
            check(
                "resources/THIRD_PARTY_NOTICES.md 存在",
                notice.is_file(),
                f"{notice.stat().st_size} B" if notice.is_file() else str(notice),
            )
            check(
                "resources/LICENSE 存在",
                license_file.is_file(),
                f"{license_file.stat().st_size} B" if license_file.is_file() else str(license_file),
            )
            dev_junk_patterns = (
                "electron/smoke",
                "m2-selftest.cjs",
                "run-electron.cjs",
                "smoke-runner",
            )
            dev_junk = [
                entry
                for entry in entries
                if any(pattern in entry for pattern in dev_junk_patterns)
                or (entry.startswith("/electron/") and entry.endswith(".ts"))
            ]
            check(
                "app.asar dev-junk 0 命中",
                not dev_junk,
                json.dumps(dev_junk[:10], ensure_ascii=False),
            )
            artifacts = {
                "root": str(UNPACKED),
                "exe": {"path": str(EXE), "bytes": EXE.stat().st_size},
                "app_asar": {"path": str(asar), "bytes": asar.stat().st_size},
                "asar_entries_sample": entries[:15],
                "asar_entry_count": len(entries),
                "third_party_notices": str(notice) if notice.is_file() else None,
                "license": str(license_file) if license_file.is_file() else None,
            }
        sidecar_dir = resources / "sidecar"
        sidecar_exe = sidecar_dir / "VideoWorkbenchSidecar.exe"
        check("resources/sidecar 存在", sidecar_dir.is_dir(), str(sidecar_dir))
        check(
            "resources/sidecar/VideoWorkbenchSidecar.exe 存在",
            sidecar_exe.is_file(),
            f"{sidecar_exe.stat().st_size} B" if sidecar_exe.is_file() else str(sidecar_exe),
        )
        artifacts["sidecar_dir"] = str(sidecar_dir) if sidecar_dir.is_dir() else None
        artifacts["sidecar_exe"] = str(sidecar_exe) if sidecar_exe.is_file() else None

    # ---------------------------------------------------------------- 打包态探针
    probe: dict = {}
    probe_rc: int | None = None
    observed_listeners: dict[str, list[int]] = {}
    probe_out = Path(tempfile.gettempdir()).resolve() / "wb-package-probe.json"
    if probe_out.exists():
        probe_out.unlink()
    temp_root = Path(tempfile.mkdtemp(prefix="wb-desktop-accept-"))
    video = make_video(temp_root)

    if EXE.is_file():
        env = dict(os.environ)
        env.pop("ELECTRON_RUN_AS_NODE", None)
        env.update(
            {
                "PYTHONIOENCODING": "utf-8",
                "WB_PACKAGE_PROBE_OUT": str(probe_out),
                "WB_SMOKE_VIDEO": str(video),
                "WB_MEDIA_ROOTS": str(temp_root),
                "WB_REPO_ROOT": str(REPO),
            }
        )
        print(".... VideoWorkbench.exe --package-probe", flush=True)
        proc = subprocess.Popen(
            [str(EXE), "--package-probe"],
            cwd=str(UNPACKED),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        deadline = time.time() + 240
        stdout_text = ""
        stderr_text = ""
        try:
            while time.time() < deadline and proc.poll() is None:
                tree = process_tree(proc.pid)
                for pid, ports in listening_ports().items():
                    if pid in tree:
                        observed_listeners.setdefault(
                            str(pid), sorted(set(observed_listeners.get(str(pid), [])) | ports)
                        )
                if probe_out.exists():
                    break
                time.sleep(1.0)
            tree = process_tree(proc.pid)
            for pid, ports in listening_ports().items():
                if pid in tree:
                    observed_listeners.setdefault(
                        str(pid), sorted(set(observed_listeners.get(str(pid), [])) | ports)
                    )
        finally:
            try:
                stdout_text, stderr_text = proc.communicate(timeout=180)
            except subprocess.TimeoutExpired:
                proc.kill()
                stdout_text, stderr_text = proc.communicate(timeout=30)
            probe_rc = proc.returncode
        if probe_out.is_file():
            probe = json.loads(probe_out.read_text(encoding="utf-8"))
            check("打包态探针 JSON 存在", True, str(probe_out))
        else:
            check(
                "打包态探针 JSON 存在",
                False,
                tail((stdout_text or "") + "\n" + (stderr_text or ""), 20),
            )
        check("打包态探针退出码 0", probe_rc == 0, f"exit={probe_rc}")
    else:
        check("打包态探针可执行", False, "exe 不存在")

    if probe:
        check(
            "打包态探针 sidecarMode == packaged-sidecar",
            probe.get("sidecarMode") == "packaged-sidecar",
            f"sidecarMode={probe.get('sidecarMode')} sidecarPid={probe.get('sidecarPid')}",
        )
        check(
            "打包态探针 RPC 往返 sidecarPid 非空",
            bool(probe.get("sidecarPid")),
            f"sidecarPid={probe.get('sidecarPid')}",
        )
        info = probe.get("appInfo") or {}
        check(
            "app.info 往返",
            bool(info.get("name")),
            f"name={info.get('name')} version={info.get('version')}",
        )
        config_name = Path(str(info.get("config_path") or "")).name
        db_name = Path(str(info.get("db_path") or "")).name
        check(
            "app.info config_path 指向 workbench.json",
            config_name == "workbench.json",
            f"config_path={info.get('config_path')}",
        )
        check(
            "app.info db_path 指向 wb.db",
            db_name == "wb.db",
            f"db_path={info.get('db_path')}",
        )
        prefs = probe.get("prefs") or {}
        before_flag = (prefs.get("before") or {}).get("dev_tools_visible")
        roundtrip = (
            isinstance(before_flag, bool)
            and (prefs.get("flipped") or {}).get("dev_tools_visible") is (not before_flag)
            and (prefs.get("after") or {}).get("dev_tools_visible") is (not before_flag)
            and (prefs.get("final") or {}).get("dev_tools_visible") is before_flag
        )
        check("app.desktop_prefs.get/put 往返", roundtrip, f"before={before_flag}")
        security = probe.get("security") or {}
        check(
            "四不变量 contextIsolation/nodeIntegration/sandbox/webSecurity",
            security.get("contextIsolation") is True
            and security.get("nodeIntegration") is False
            and security.get("sandbox") is True
            and security.get("webSecurity") is True,
            json.dumps(security, ensure_ascii=False),
        )
        media = probe.get("media") or {}
        range_status = (media.get("range") or {}).get("status")
        denied_status = (media.get("unauthorized") or {}).get("status")
        check("wb-media:// 206 Range", range_status == 206, f"status={range_status}")
        check("wb-media:// 越权 403", denied_status == 403, f"status={denied_status}")
        for item in probe.get("checks") or []:
            if not item.get("ok"):
                check("探针子项：" + str(item.get("name")), False, str(item.get("note") or ""))

    check(
        "运行期零新增 TCP LISTENING",
        not observed_listeners,
        json.dumps(observed_listeners, ensure_ascii=False),
    )

    # ---------------------------------------------------------------- 孤儿与配置
    if probe:
        sidecar_pid = probe.get("sidecarPid")
        helper_pid = probe.get("jobObjectPid")
        time.sleep(1.5)
        check(
            "退出后无 sidecar / Job Object 孤儿",
            not pid_alive(sidecar_pid) and not pid_alive(helper_pid),
            f"sidecar={sidecar_pid} helper={helper_pid}",
        )
    after = configs()
    changed = {
        path: {"before": before.get(path), "after": after.get(path)}
        for path in before
        if before.get(path) != after.get(path)
    }
    check(
        "六份真实配置/数据文件 sha256 前后一致",
        not changed,
        json.dumps(changed, ensure_ascii=False),
    )

    ok = all(item["ok"] for item in checks)
    payload = {
        "root": str(UNPACKED),
        "startedAt": started,
        "finishedAt": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "checks": checks,
        "artifacts": artifacts,
        "probe": probe,
        "probeExit": probe_rc,
        "observedTcpListeners": observed_listeners,
        "configSha256": {"before": before, "after": after},
        "verdict": "PASS" if ok else "FAIL",
    }
    OUT.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"RESULT {OUT}", flush=True)
    print(f"VERDICT {'PASS' if ok else 'FAIL'} (EXIT={0 if ok else 1})", flush=True)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
