import asyncio
import logging
import os
import sys
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from pydantic import ValidationError

from analyzer.schemas.indexing import AnalyzeSymbolsRequest, AnalyzeSymbolsResponse

AnalyzerFailureCode = Literal[
    "ANALYZER_REQUEST_TOO_LARGE",
    "ANALYZER_FILE_TOO_LARGE",
    "ANALYZER_CONFIG_TOO_LARGE",
    "ANALYZER_BUSY",
    "ANALYZER_TIMEOUT",
    "ANALYZER_OUTPUT_LIMIT_EXCEEDED",
    "ANALYZER_SUBPROCESS_FAILED",
    "ANALYZER_INVALID_RESPONSE",
]


class AnalyzerExecutionError(RuntimeError):
    """Explicit infrastructure/validation failure from the isolated analyzer boundary."""

    def __init__(self, code: AnalyzerFailureCode, message: str, *, http_status: int) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status


@dataclass(frozen=True, slots=True)
class SubprocessHostConfig:
    """Configuration for the isolated one-process-per-request analyzer host.

    Note: Subprocess isolation with a sanitized environment and hard parent deadline
    is NOT a complete OS sandbox on Windows; production Linux deployments must enforce
    container/cgroup CPU, memory, and network-namespace restrictions.
    """

    max_concurrency: int = 1
    concurrency_wait_timeout_ms: int | None = None
    max_request_bytes: int = 10_485_760
    max_files_per_batch: int = 500
    max_file_bytes: int = 1_048_576
    max_aggregate_source_bytes: int = 8_388_608
    max_stdout_bytes: int = 16_777_216
    max_stderr_bytes: int = 65_536
    hard_timeout_ms: int = 35_000
    terminate_grace_ms: int = 1_000
    command: tuple[str, ...] | None = None


_ALLOWED_SYSTEM_ENV_KEYS = (
    "PATH",
    "SYSTEMROOT",
    "COMSPEC",
    "WINDIR",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "LC_ALL",
)


_logger = logging.getLogger("analyzer.subprocess_host")


def build_sanitized_env(
    *,
    base_env: Mapping[str, str] | None = None,
    src_root: Path | None = None,
) -> dict[str, str]:
    """Construct a minimal, credential-free environment for the child analyzer process."""
    source = base_env if base_env is not None else os.environ
    env: dict[str, str] = {}
    for key in _ALLOWED_SYSTEM_ENV_KEYS:
        val = source.get(key)
        if val is not None:
            env[key] = val

    resolved_src = src_root if src_root is not None else Path(__file__).resolve().parents[2]
    env["PYTHONPATH"] = str(resolved_src)
    env["PYTHONNOUSERSITE"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUTF8"] = "1"
    return env


class _OutputLimitExceededError(Exception):
    def __init__(self, stream_name: str, limit: int) -> None:
        super().__init__(f"Child {stream_name} exceeded {limit} bytes")
        self.stream_name = stream_name
        self.limit = limit


async def _read_bounded_stream(
    stream: asyncio.StreamReader | None,
    *,
    stream_name: str,
    max_bytes: int,
    chunk_size: int = 8192,
) -> bytes:
    if stream is None:
        return b""
    chunks: list[bytes] = []
    total = 0
    while True:
        chunk = await stream.read(chunk_size)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise _OutputLimitExceededError(stream_name, max_bytes)
        chunks.append(chunk)
    return b"".join(chunks)


async def _terminate_process_tree(
    proc: asyncio.subprocess.Process,
    *,
    grace_ms: int,
) -> None:
    if proc.returncode is not None:
        return
    try:
        proc.terminate()
    except ProcessLookupError:
        return

    try:
        await asyncio.wait_for(proc.wait(), timeout=max(0.05, grace_ms / 1000.0))
        return
    except TimeoutError:
        pass

    try:
        proc.kill()
    except ProcessLookupError:
        return
    await proc.wait()


class SubprocessAnalyzerHost:
    """Supervises one isolated Python analyzer subprocess per request."""

    def __init__(self, config: SubprocessHostConfig | None = None) -> None:
        self._config = config if config is not None else SubprocessHostConfig()
        if self._config.max_concurrency < 1:
            raise ValueError("max_concurrency must be >= 1")
        self._semaphore = asyncio.Semaphore(self._config.max_concurrency)
        self._active_count = 0
        self._max_observed_active = 0
        self._cleanup_tasks: set[asyncio.Task[None]] = set()

    def _schedule_orphan_cleanup(
        self,
        spawn_task: asyncio.Task[asyncio.subprocess.Process] | None,
        proc: asyncio.subprocess.Process | None,
        restricted_cwd: tempfile.TemporaryDirectory[str],
    ) -> None:
        async def _reap() -> None:
            target = proc
            try:
                if target is None and spawn_task is not None:
                    if not spawn_task.done():
                        target = await spawn_task
                    elif not spawn_task.cancelled() and spawn_task.exception() is None:
                        target = spawn_task.result()
                if target is not None:
                    await _terminate_process_tree(
                        target,
                        grace_ms=self._config.terminate_grace_ms,
                    )
            except Exception as exc:
                _logger.warning("Orphan analyzer cleanup error: %s", exc)
            finally:
                try:
                    restricted_cwd.cleanup()
                except Exception as exc:
                    _logger.warning("Temporary directory cleanup error: %s", exc)

        def _on_cleanup_done(done_task: asyncio.Task[None]) -> None:
            self._cleanup_tasks.discard(done_task)
            if not done_task.cancelled():
                exc = done_task.exception()
                if exc is not None:
                    _logger.warning("Unexpected cleanup task failure: %s", exc)

        task = asyncio.create_task(_reap())
        self._cleanup_tasks.add(task)
        task.add_done_callback(_on_cleanup_done)

    @property
    def config(self) -> SubprocessHostConfig:
        return self._config

    @property
    def active_count(self) -> int:
        return self._active_count

    @property
    def max_observed_active(self) -> int:
        return self._max_observed_active

    def _validate_request_limits(self, request: AnalyzeSymbolsRequest) -> bytes:
        config_bytes = sum(
            len(c.content.encode("utf-8", errors="replace")) for c in request.config_files
        )
        if config_bytes > self._config.max_request_bytes:
            raise AnalyzerExecutionError(
                "ANALYZER_CONFIG_TOO_LARGE",
                (
                    f"Config files size {config_bytes} exceeds request limit "
                    f"{self._config.max_request_bytes}"
                ),
                http_status=413,
            )

        agg_bytes = 0
        for f in request.files:
            file_bytes = len(f.content.encode("utf-8", errors="replace"))
            if file_bytes > self._config.max_file_bytes:
                raise AnalyzerExecutionError(
                    "ANALYZER_FILE_TOO_LARGE",
                    (
                        f"Source file '{f.path}' size {file_bytes} exceeds limit "
                        f"{self._config.max_file_bytes}"
                    ),
                    http_status=413,
                )
            agg_bytes += file_bytes

        if len(request.files) > self._config.max_files_per_batch:
            raise AnalyzerExecutionError(
                "ANALYZER_REQUEST_TOO_LARGE",
                f"File count {len(request.files)} exceeds limit {self._config.max_files_per_batch}",
                http_status=413,
            )

        if agg_bytes > self._config.max_aggregate_source_bytes:
            raise AnalyzerExecutionError(
                "ANALYZER_REQUEST_TOO_LARGE",
                (
                    f"Aggregate source bytes {agg_bytes} exceeds limit "
                    f"{self._config.max_aggregate_source_bytes}"
                ),
                http_status=413,
            )

        payload_bytes = request.model_dump_json(by_alias=True).encode("utf-8")
        if len(payload_bytes) > self._config.max_request_bytes:
            raise AnalyzerExecutionError(
                "ANALYZER_REQUEST_TOO_LARGE",
                (
                    f"Serialized request size {len(payload_bytes)} exceeds limit "
                    f"{self._config.max_request_bytes}"
                ),
                http_status=413,
            )
        return payload_bytes

    async def analyze(self, request: AnalyzeSymbolsRequest) -> AnalyzeSymbolsResponse:
        # Validate and serialize BEFORE acquiring slot or spawning child
        payload_bytes = self._validate_request_limits(request)

        wait_ms = self._config.concurrency_wait_timeout_ms
        if wait_ms is not None:
            try:
                await asyncio.wait_for(self._semaphore.acquire(), timeout=wait_ms / 1000.0)
            except TimeoutError as exc:
                raise AnalyzerExecutionError(
                    "ANALYZER_BUSY",
                    "Analyzer concurrency limit reached; try again later",
                    http_status=503,
                ) from exc
        else:
            await self._semaphore.acquire()

        self._active_count += 1
        if self._active_count > self._max_observed_active:
            self._max_observed_active = self._active_count

        try:
            return await self._run_isolated_subprocess(payload_bytes)
        finally:
            self._active_count -= 1
            self._semaphore.release()

    async def _run_isolated_subprocess(self, payload_bytes: bytes) -> AnalyzeSymbolsResponse:
        cmd = (
            self._config.command
            if self._config.command is not None
            else (sys.executable, "-m", "analyzer.engine.subprocess_worker")
        )
        sanitized_env = build_sanitized_env()

        restricted_cwd_obj = tempfile.TemporaryDirectory(prefix="forgelens-analyzer-")
        restricted_cwd = restricted_cwd_obj.name
        proc: asyncio.subprocess.Process | None = None
        spawn_task: asyncio.Task[asyncio.subprocess.Process] | None = None
        handed_to_bg_cleanup = False

        async def _cleanup_spawned_process() -> None:
            nonlocal proc
            if proc is None and spawn_task is not None:
                try:
                    if not spawn_task.done():
                        proc = await asyncio.shield(spawn_task)
                    elif not spawn_task.cancelled() and spawn_task.exception() is None:
                        proc = spawn_task.result()
                except Exception:
                    proc = None
            if proc is not None:
                await asyncio.shield(
                    _terminate_process_tree(
                        proc,
                        grace_ms=self._config.terminate_grace_ms,
                    )
                )

        async def _spawn_and_communicate() -> tuple[bytes, bytes, int]:
            nonlocal proc, spawn_task
            spawn_task = asyncio.create_task(
                asyncio.create_subprocess_exec(
                    *cmd,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                    cwd=restricted_cwd,
                    env=sanitized_env,
                )
            )
            proc = await asyncio.shield(spawn_task)

            if proc.stdin is not None:
                try:
                    proc.stdin.write(payload_bytes)
                    await proc.stdin.drain()
                    proc.stdin.close()
                    await proc.stdin.wait_closed()
                except (BrokenPipeError, ConnectionResetError):
                    pass

            stdout_task = asyncio.create_task(
                _read_bounded_stream(
                    proc.stdout,
                    stream_name="stdout",
                    max_bytes=self._config.max_stdout_bytes,
                )
            )
            stderr_task = asyncio.create_task(
                _read_bounded_stream(
                    proc.stderr,
                    stream_name="stderr",
                    max_bytes=self._config.max_stderr_bytes,
                )
            )

            try:
                stdout_bytes, stderr_bytes = await asyncio.gather(stdout_task, stderr_task)
            except BaseException:
                stdout_task.cancel()
                stderr_task.cancel()
                await asyncio.gather(stdout_task, stderr_task, return_exceptions=True)
                raise

            returncode = await proc.wait()
            return stdout_bytes, stderr_bytes, returncode

        try:
            try:
                stdout_bytes, stderr_bytes, returncode = await asyncio.wait_for(
                    _spawn_and_communicate(),
                    timeout=self._config.hard_timeout_ms / 1000.0,
                )
            except TimeoutError as exc:
                await _cleanup_spawned_process()
                raise AnalyzerExecutionError(
                    "ANALYZER_TIMEOUT",
                    (
                        f"Analyzer subprocess exceeded hard deadline of "
                        f"{self._config.hard_timeout_ms}ms"
                    ),
                    http_status=504,
                ) from exc
            except asyncio.CancelledError:
                try:
                    await _cleanup_spawned_process()
                except BaseException:
                    handed_to_bg_cleanup = True
                    self._schedule_orphan_cleanup(spawn_task, proc, restricted_cwd_obj)
                raise
            except _OutputLimitExceededError as exc:
                await _cleanup_spawned_process()
                raise AnalyzerExecutionError(
                    "ANALYZER_OUTPUT_LIMIT_EXCEEDED",
                    str(exc),
                    http_status=502,
                ) from exc
        finally:
            if not handed_to_bg_cleanup:
                restricted_cwd_obj.cleanup()

        if returncode != 0:
            err_excerpt = stderr_bytes.decode("utf-8", errors="replace").strip()[:300]
            raise AnalyzerExecutionError(
                "ANALYZER_SUBPROCESS_FAILED",
                f"Analyzer subprocess exited with code {returncode}: {err_excerpt}",
                http_status=502,
            )

        try:
            return AnalyzeSymbolsResponse.model_validate_json(stdout_bytes)
        except (ValidationError, ValueError) as exc:
            raise AnalyzerExecutionError(
                "ANALYZER_INVALID_RESPONSE",
                f"Analyzer subprocess returned invalid contract response: {exc}",
                http_status=502,
            ) from exc
