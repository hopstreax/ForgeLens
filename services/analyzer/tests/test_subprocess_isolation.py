import asyncio
import json
import os
import sys
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from analyzer.config import AnalyzerSettings
from analyzer.engine.subprocess_host import (
    AnalyzerExecutionError,
    SubprocessAnalyzerHost,
    SubprocessHostConfig,
    build_sanitized_env,
)
from analyzer.main import create_app
from analyzer.schemas.indexing import AnalyzerVersionInfo, AnalyzeSymbolsRequest

FIXTURES_DIR = (
    Path(__file__).resolve().parents[3] / "packages" / "contracts" / "fixtures" / "indexing"
)


def _make_request(
    *,
    files: list[dict[str, str]] | None = None,
    max_file_bytes: int = 1_048_576,
    max_ast_nodes: int = 500_000,
    parse_timeout_ms: int = 5_000,
) -> AnalyzeSymbolsRequest:
    default_files = [
        {
            "path": "src/app.ts",
            "objectSha": "a" * 40,
            "language": "typescript",
            "content": "export function greet(name: string): string { return name; }\n",
        }
    ]
    return AnalyzeSymbolsRequest.model_validate(
        {
            "contractVersion": "v1",
            "revisionId": str(uuid4()),
            "commitSha": "b" * 40,
            "indexId": str(uuid4()),
            "generation": 1,
            "analyzerVersion": "0.1.0",
            "enableCompilerEnrichment": False,
            "files": files if files is not None else default_files,
            "configFiles": [],
            "limits": {
                "parseTimeoutMs": parse_timeout_ms,
                "compilerTimeoutMs": 5000,
                "maxFileBytes": max_file_bytes,
                "maxAstNodes": max_ast_nodes,
                "compilerMaxOldSpaceMb": 256,
            },
        }
    )


def test_real_subprocess_round_trip_empty_and_malformed_sources() -> None:
    host = SubprocessAnalyzerHost(SubprocessHostConfig())

    # 1. Valid TypeScript source
    req = _make_request()
    resp = asyncio.run(host.analyze(req))
    assert resp.semantic_status == "SKIPPED"
    assert resp.indexed_file_count == 1
    assert any(s.name == "greet" and s.syntax_source == "TREE_SITTER" for s in resp.symbols)
    assert all(s.semantic_source is None for s in resp.symbols)

    # 2. Empty source
    empty_req = _make_request(
        files=[
            {
                "path": "src/empty.ts",
                "objectSha": "c" * 40,
                "language": "typescript",
                "content": "",
            }
        ]
    )
    empty_resp = asyncio.run(host.analyze(empty_req))
    assert empty_resp.indexed_file_count == 1
    assert empty_resp.symbols == []
    assert empty_resp.diagnostics == []

    # 3. Malformed source recovers valid sibling while reporting diagnostics
    mal_req = _make_request(
        files=[
            {
                "path": "src/malformed.ts",
                "objectSha": "d" * 40,
                "language": "typescript",
                "content": "export function ok() { return 1; }\nconst broken = ;\n",
            }
        ]
    )
    mal_resp = asyncio.run(host.analyze(mal_req))
    assert mal_resp.indexed_file_count == 1
    assert any(s.name == "ok" for s in mal_resp.symbols)
    assert any(d.code == "SYNTAX_ERROR" for d in mal_resp.diagnostics)


def test_cooperative_parser_abort_omits_partial_symbols() -> None:
    host = SubprocessAnalyzerHost(SubprocessHostConfig())
    many_fns = "\n".join(
        f"export function fn{i}(x: number): number {{ return x + {i}; }}" for i in range(20)
    )
    req = _make_request(
        files=[
            {
                "path": "src/big.ts",
                "objectSha": "e" * 40,
                "language": "typescript",
                "content": many_fns,
            }
        ],
        max_ast_nodes=100,
    )
    resp = asyncio.run(host.analyze(req))
    assert resp.indexed_file_count == 0
    assert resp.symbols == []
    assert resp.module_edges == []
    assert any(d.code == "AST_NODE_LIMIT_EXCEEDED" for d in resp.diagnostics)


def test_hard_parent_timeout_terminates_unresponsive_child_and_cleans_up(
    tmp_path: Path,
) -> None:
    pid_file = tmp_path / "child.pid"
    script = tmp_path / "hang_child.py"
    script.write_text(
        f"""
import os, pathlib, time
pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
while True:
    time.sleep(0.5)
""",
        encoding="utf-8",
    )

    host = SubprocessAnalyzerHost(
        SubprocessHostConfig(
            hard_timeout_ms=250,
            terminate_grace_ms=100,
            command=(sys.executable, str(script)),
        )
    )
    with pytest.raises(AnalyzerExecutionError) as exc_info:
        asyncio.run(host.analyze(_make_request()))

    assert exc_info.value.code == "ANALYZER_TIMEOUT"
    assert exc_info.value.http_status == 504

    if pid_file.exists():
        child_pid = int(pid_file.read_text(encoding="utf-8").strip())
        # Verify child process is no longer alive (OSError on kill(pid, 0) on POSIX/Windows)
        with pytest.raises(OSError):
            os.kill(child_pid, 0)


def test_child_crash_and_invalid_json_fail_closed() -> None:
    crash_host = SubprocessAnalyzerHost(
        SubprocessHostConfig(command=(sys.executable, "-c", "import sys; sys.exit(3)"))
    )
    with pytest.raises(AnalyzerExecutionError) as crash_exc:
        asyncio.run(crash_host.analyze(_make_request()))
    assert crash_exc.value.code == "ANALYZER_SUBPROCESS_FAILED"
    assert crash_exc.value.http_status == 502

    bad_json_host = SubprocessAnalyzerHost(
        SubprocessHostConfig(command=(sys.executable, "-c", "print('{not valid json')"))
    )
    with pytest.raises(AnalyzerExecutionError) as json_exc:
        asyncio.run(bad_json_host.analyze(_make_request()))
    assert json_exc.value.code == "ANALYZER_INVALID_RESPONSE"
    assert json_exc.value.http_status == 502


def test_oversized_stdout_and_stderr_abort_and_kill_child() -> None:
    stdout_spammer = SubprocessAnalyzerHost(
        SubprocessHostConfig(
            max_stdout_bytes=128,
            command=(
                sys.executable,
                "-c",
                "import sys; sys.stdout.write('x' * 50000); sys.stdout.flush()",
            ),
        )
    )
    with pytest.raises(AnalyzerExecutionError) as out_exc:
        asyncio.run(stdout_spammer.analyze(_make_request()))
    assert out_exc.value.code == "ANALYZER_OUTPUT_LIMIT_EXCEEDED"
    assert out_exc.value.http_status == 502

    stderr_spammer = SubprocessAnalyzerHost(
        SubprocessHostConfig(
            max_stderr_bytes=128,
            command=(
                sys.executable,
                "-c",
                "import sys; sys.stderr.write('e' * 50000); sys.stderr.flush()",
            ),
        )
    )
    with pytest.raises(AnalyzerExecutionError) as err_exc:
        asyncio.run(stderr_spammer.analyze(_make_request()))
    assert err_exc.value.code == "ANALYZER_OUTPUT_LIMIT_EXCEEDED"
    assert err_exc.value.http_status == 502


def test_oversized_request_rejected_before_spawning() -> None:
    # Command would fail if spawned; proving pre-spawn rejection
    never_spawn_cmd = (sys.executable, "-c", "import sys; sys.exit(99)")
    host = SubprocessAnalyzerHost(
        SubprocessHostConfig(
            max_request_bytes=600,
            command=never_spawn_cmd,
        )
    )
    req = _make_request(
        files=[
            {
                "path": "src/a.ts",
                "objectSha": "a" * 40,
                "language": "typescript",
                "content": "x" * 200,
            },
            {
                "path": "src/b.ts",
                "objectSha": "b" * 40,
                "language": "typescript",
                "content": "y" * 200,
            },
        ]
    )
    with pytest.raises(AnalyzerExecutionError) as exc_info:
        asyncio.run(host.analyze(req))
    assert exc_info.value.code == "ANALYZER_REQUEST_TOO_LARGE"
    assert exc_info.value.http_status == 413


def test_concurrency_limit_enforced_and_busy_rejection() -> None:
    async def _run_concurrent() -> tuple[int, str]:
        # Controlled child that writes one line to stdout and waits briefly for stdin EOF
        child_cmd = (
            sys.executable,
            "-c",
            "import sys, time; sys.stdin.read(); time.sleep(0.15); sys.exit(1)",
        )
        host = SubprocessAnalyzerHost(
            SubprocessHostConfig(
                max_concurrency=1,
                concurrency_wait_timeout_ms=20,
                command=child_cmd,
            )
        )
        t1 = asyncio.create_task(host.analyze(_make_request()))
        await asyncio.sleep(0.03)
        busy_code = ""
        try:
            await host.analyze(_make_request())
        except AnalyzerExecutionError as exc:
            busy_code = exc.code

        with pytest.raises(AnalyzerExecutionError):
            await t1
        return host.max_observed_active, busy_code

    max_active, busy_code = asyncio.run(_run_concurrent())
    assert max_active == 1
    assert busy_code == "ANALYZER_BUSY"


def test_environment_sanitization_strips_secrets() -> None:
    dirty_env = {
        "PATH": "/usr/bin",
        "DATABASE_URL": "postgresql://secret",
        "REDIS_URL": "redis://secret",
        "GITHUB_TOKEN": "ghp_secret",
        "OPENAI_API_KEY": "sk-secret",
    }
    clean = build_sanitized_env(base_env=dirty_env)
    assert clean["PATH"] == "/usr/bin"
    assert "DATABASE_URL" not in clean
    assert "REDIS_URL" not in clean
    assert "GITHUB_TOKEN" not in clean
    assert "OPENAI_API_KEY" not in clean
    assert clean["PYTHONNOUSERSITE"] == "1"


def test_fastapi_analyze_and_health_endpoints() -> None:
    app = create_app()
    req_json: dict[str, Any] = json.loads(
        (FIXTURES_DIR / "analyze-symbols-request.valid.json").read_text(encoding="utf-8")
    )

    with TestClient(app) as client:
        health = client.get("/internal/v1/health")
        assert health.status_code == 200

        resp = client.post("/internal/v1/analyze/symbols", json=req_json)
        assert resp.status_code == 200
        body = resp.json()
        assert body["contractVersion"] == "v1"
        assert body["semanticStatus"] == "SKIPPED"
        assert body["indexedFileCount"] == 2
        assert any(s["name"] == "main" for s in body["symbols"])
        assert any(e["rawSpecifier"] == "./helper" for e in body["moduleEdges"])

        invalid_resp = client.post("/internal/v1/analyze/symbols", json={"bad": "payload"})
        assert invalid_resp.status_code == 422

        malformed_json_resp = client.post(
            "/internal/v1/analyze/symbols",
            content=b"{not-json",
            headers={"content-type": "application/json"},
        )
        assert malformed_json_resp.status_code == 422


def test_http_boundary_rejects_oversized_raw_body_and_file_limits_before_spawn() -> None:
    app = create_app(
        host_config=SubprocessHostConfig(
            max_request_bytes=1200,
            max_files_per_batch=1,
            max_file_bytes=64,
            max_aggregate_source_bytes=100,
            command=(sys.executable, "-c", "import sys; sys.exit(99)"),
        )
    )
    with TestClient(app) as client:
        # 1. Oversized raw HTTP body (rejected before Pydantic parsing or spawning)
        oversized_raw = b'{"padding":"' + (b"a" * 2000) + b'"}'
        r_raw = client.post(
            "/internal/v1/analyze/symbols",
            content=oversized_raw,
            headers={"content-type": "application/json"},
        )
        assert r_raw.status_code == 413
        assert r_raw.json()["error"]["code"] == "ANALYZER_REQUEST_TOO_LARGE"

        # 2. Excessive individual source file size (65 > max_file_bytes=64)
        req_big_file = _make_request(
            files=[
                {
                    "path": "src/a.ts",
                    "objectSha": "a" * 40,
                    "language": "typescript",
                    "content": "x" * 65,
                }
            ]
        ).model_dump(mode="json", by_alias=True)
        r_file = client.post("/internal/v1/analyze/symbols", json=req_big_file)
        assert r_file.status_code == 413
        assert r_file.json()["error"]["code"] == "ANALYZER_FILE_TOO_LARGE"

        # 3. Excessive file count (2 > max_files_per_batch=1)
        req_many = _make_request(
            files=[
                {
                    "path": "src/a.ts",
                    "objectSha": "a" * 40,
                    "language": "typescript",
                    "content": "a",
                },
                {
                    "path": "src/b.ts",
                    "objectSha": "b" * 40,
                    "language": "typescript",
                    "content": "b",
                },
            ]
        ).model_dump(mode="json", by_alias=True)
        r_many = client.post("/internal/v1/analyze/symbols", json=req_many)
        assert r_many.status_code == 413
        assert r_many.json()["error"]["code"] == "ANALYZER_REQUEST_TOO_LARGE"

    # 4. Excessive config files (unsplittable envelope/config error)
    host_cfg = SubprocessAnalyzerHost(
        SubprocessHostConfig(
            max_request_bytes=1200,
            command=(sys.executable, "-c", "import sys; sys.exit(99)"),
        )
    )
    cfg_req = _make_request()
    cfg_req = AnalyzeSymbolsRequest.model_validate(
        {
            **cfg_req.model_dump(mode="json", by_alias=True),
            "configFiles": [
                {"path": "tsconfig.json", "objectSha": "c" * 40, "content": "x" * 1300}
            ],
        }
    )
    with pytest.raises(AnalyzerExecutionError) as cfg_exc:
        asyncio.run(host_cfg.analyze(cfg_req))
    assert cfg_exc.value.code == "ANALYZER_CONFIG_TOO_LARGE"
    assert cfg_exc.value.http_status == 413


def test_spawn_race_cancellation_and_timeout_terminate_late_process(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    pid_file = tmp_path / "race_child.pid"
    script = tmp_path / "race_child.py"
    script.write_text(
        f"""
import os, pathlib, time
pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
while True:
    time.sleep(0.5)
""",
        encoding="utf-8",
    )

    real_create = asyncio.create_subprocess_exec
    spawn_started = asyncio.Event()
    allow_return = asyncio.Event()

    async def delayed_create(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        proc = await real_create(*args, **kwargs)
        while not pid_file.exists():
            await asyncio.sleep(0.01)
        spawn_started.set()
        await allow_return.wait()
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", delayed_create)

    # 1. Cancellation while spawn_task is pending after OS process creation
    async def _run_cancel_during_spawn() -> None:
        host = SubprocessAnalyzerHost(
            SubprocessHostConfig(
                hard_timeout_ms=5_000,
                terminate_grace_ms=100,
                command=(sys.executable, str(script)),
            )
        )
        task = asyncio.create_task(host.analyze(_make_request()))
        await spawn_started.wait()
        task.cancel()
        await asyncio.sleep(0.02)
        allow_return.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert host.active_count == 0

    asyncio.run(_run_cancel_during_spawn())
    pid1 = int(pid_file.read_text(encoding="utf-8").strip())
    with pytest.raises(OSError):
        os.kill(pid1, 0)

    # 2. Hard timeout while spawn_task is pending
    pid_file.unlink()
    spawn_started.clear()
    allow_return.clear()

    async def delayed_timeout_create(*args: Any, **kwargs: Any) -> asyncio.subprocess.Process:
        proc = await real_create(*args, **kwargs)
        while not pid_file.exists():
            await asyncio.sleep(0.01)
        spawn_started.set()
        await asyncio.sleep(0.25)
        return proc

    monkeypatch.setattr(asyncio, "create_subprocess_exec", delayed_timeout_create)

    async def _run_timeout_during_spawn() -> None:
        host = SubprocessAnalyzerHost(
            SubprocessHostConfig(
                hard_timeout_ms=50,
                terminate_grace_ms=100,
                command=(sys.executable, str(script)),
            )
        )
        with pytest.raises(AnalyzerExecutionError) as exc_info:
            await host.analyze(_make_request())
        assert exc_info.value.code == "ANALYZER_TIMEOUT"
        assert exc_info.value.http_status == 504

    asyncio.run(_run_timeout_during_spawn())
    pid2 = int(pid_file.read_text(encoding="utf-8").strip())
    with pytest.raises(OSError):
        os.kill(pid2, 0)


def test_internal_auth_and_version_endpoint_policy() -> None:
    with pytest.raises(ValidationError, match="ANALYZER_INTERNAL_TOKEN"):
        AnalyzerSettings(env="production", internal_token=None)
    with pytest.raises(ValidationError, match="ANALYZER_INTERNAL_TOKEN"):
        AnalyzerSettings(env="production", internal_token="too-short")

    secret = "a" * 32
    prod_settings = AnalyzerSettings(env="production", internal_token=secret)
    app = create_app(settings=prod_settings)
    req_json: dict[str, Any] = json.loads(
        (FIXTURES_DIR / "analyze-symbols-request.valid.json").read_text(encoding="utf-8")
    )

    with TestClient(app) as client:
        assert client.get("/internal/v1/health").status_code == 200

        assert client.get("/internal/v1/version").status_code == 401
        assert (
            client.get(
                "/internal/v1/version",
                headers={"X-Internal-Service-Token": "b" * 32},
            ).status_code
            == 401
        )
        assert client.post("/internal/v1/analyze/symbols", json=req_json).status_code == 401

        ver_resp = client.get(
            "/internal/v1/version",
            headers={"X-Internal-Service-Token": secret},
        )
        assert ver_resp.status_code == 200
        parsed_ver = AnalyzerVersionInfo.model_validate(ver_resp.json())
        assert parsed_ver.contract_version == "v1"
        assert len(parsed_ver.effective_version_hash) == 64

        ok_analyze = client.post(
            "/internal/v1/analyze/symbols",
            json=req_json,
            headers={"X-Internal-Service-Token": secret},
        )
        assert ok_analyze.status_code == 200
        assert (
            ok_analyze.json()["versionInfo"]["effectiveVersionHash"]
            == parsed_ver.effective_version_hash
        )


def test_parent_cancellation_terminates_running_child_without_orphan(tmp_path: Path) -> None:
    pid_file = tmp_path / "cancel_child.pid"
    script = tmp_path / "cancel_child.py"
    script.write_text(
        f"""
import os, pathlib, time
pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()), encoding="utf-8")
while True:
    time.sleep(0.5)
""",
        encoding="utf-8",
    )

    async def _run_and_cancel() -> None:
        host = SubprocessAnalyzerHost(
            SubprocessHostConfig(
                hard_timeout_ms=10_000,
                terminate_grace_ms=100,
                command=(sys.executable, str(script)),
            )
        )
        task = asyncio.create_task(host.analyze(_make_request()))
        for _ in range(50):
            if pid_file.exists():
                break
            await asyncio.sleep(0.02)
        assert pid_file.exists()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert host.active_count == 0

    asyncio.run(_run_and_cancel())
    child_pid = int(pid_file.read_text(encoding="utf-8").strip())
    with pytest.raises(OSError):
        os.kill(child_pid, 0)


def test_single_small_file_exceeding_request_envelope_returns_request_too_large() -> None:
    host = SubprocessAnalyzerHost(
        SubprocessHostConfig(
            max_file_bytes=10_000,
            max_aggregate_source_bytes=10_000,
            max_request_bytes=300,
            command=(sys.executable, "-c", "import sys; sys.exit(99)"),
        )
    )
    req = _make_request(
        files=[
            {
                "path": "src/small.ts",
                "objectSha": "a" * 40,
                "language": "typescript",
                "content": "export const x = 1;",
            }
        ]
    )
    with pytest.raises(AnalyzerExecutionError) as exc_info:
        asyncio.run(host.analyze(req))
    assert exc_info.value.code == "ANALYZER_REQUEST_TOO_LARGE"
    assert exc_info.value.http_status == 413


def test_orphan_cleanup_task_handles_failures_and_clears_strong_ref() -> None:
    class _FailingTempDir:
        name = "unused"

        def cleanup(self) -> None:
            raise OSError("simulated cleanup failure")

    async def _exercise() -> None:
        host = SubprocessAnalyzerHost(SubprocessHostConfig())

        async def _failing_spawn() -> asyncio.subprocess.Process:
            raise RuntimeError("simulated spawn failure")

        spawn_task = asyncio.create_task(_failing_spawn())
        host._schedule_orphan_cleanup(
            spawn_task,
            None,
            _FailingTempDir(),  # type: ignore[arg-type]
        )
        assert len(host._cleanup_tasks) == 1
        pending = list(host._cleanup_tasks)
        await asyncio.gather(*pending)
        assert len(host._cleanup_tasks) == 0

    asyncio.run(_exercise())
