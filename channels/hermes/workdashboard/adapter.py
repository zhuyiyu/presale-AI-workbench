"""Work Dashboard platform adapter for the Hermes gateway.

The adapter only polls the fixed relay endpoints, binds each delivered job to
its session for the lifetime of that job, and replies through the matching
``/reply`` endpoint. It never sends unsolicited messages.
"""

from __future__ import annotations

import asyncio
import inspect
import logging
import os
import re
import time
import uuid
from typing import Any, Optional

try:
    import aiohttp
except ImportError:  # pragma: no cover - reported through check_requirements
    aiohttp = None  # type: ignore[assignment]

from gateway.config import Platform
from gateway.platforms.base import BasePlatformAdapter, SendResult
from gateway.platforms.event import MessageEvent

logger = logging.getLogger(__name__)

_RELAY_BASE_URL = os.environ.get("WB_RELAY_BASE_URL", "http://127.0.0.1:8081").rstrip("/")
_TAKE_URL = f"{_RELAY_BASE_URL}/take"
_REPLY_URL = f"{_RELAY_BASE_URL}/reply"
_CATALOG_URL = f"{_RELAY_BASE_URL}/catalog"
_AGENT_KEY_ENV = "WB_AGENT_KEY"
_OWNER_USER_ID = "wb-owner"
_DEFAULT_MESSAGE_TEXT = "工作台对话"
_TASK_TTL_SECONDS = 55.0
_BACKOFF_INITIAL_SECONDS = 1.0
_BACKOFF_MAX_SECONDS = 30.0
_MAX_REPLY_CHARS = 262144
_REQUEST_TIMEOUT_SECONDS = 20.0
_CONNECT_TIMEOUT_SECONDS = 5.0
_SESSION_RE = re.compile(r"^[0-9a-f]{64}$")


def check_requirements() -> bool:
    """Passive dependency probe used by the Hermes plugin registry."""
    return aiohttp is not None


def _read_agent_key() -> Optional[str]:
    """Read the relay bearer token from the environment without logging it."""
    raw = os.environ.get(_AGENT_KEY_ENV)
    if not isinstance(raw, str):
        return None
    value = raw.strip()
    if not value:
        return None
    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return None
    return value


def _valid_job_id(value: Any) -> bool:
    if not isinstance(value, str):
        return False
    try:
        parsed = uuid.UUID(value)
    except (ValueError, TypeError, AttributeError):
        return False
    return str(parsed) == value


def _valid_session(value: Any) -> bool:
    return isinstance(value, str) and _SESSION_RE.fullmatch(value) is not None


class WorkAdapter(BasePlatformAdapter):
    """Hermes platform adapter wrapping the Work Dashboard relay client."""

    def __init__(self, config):
        super().__init__(config, Platform("workdashboard"))
        self._session: Any = None
        self._timeout: Any = None
        self._loop_task: Optional[asyncio.Task] = None
        self._closing = False
        self._connected = False
        self._running = False

        # Only one job is active at a time. send()/get_chat_info() are strictly
        # bound to this active job and its session id.
        self._active_job_id: Optional[str] = None
        self._active_chat_id: Optional[str] = None
        self._active_deadline: float = 0.0
        self._active_replied = False

    # -- connection lifecycle ------------------------------------------------

    def _mark_adapter_connected(self) -> None:
        self._connected = True
        marker = getattr(self, "_mark_connected", None)
        if callable(marker):
            marker()

    def _mark_adapter_disconnected(self) -> None:
        was_connected = self._connected
        self._connected = False
        if not was_connected:
            return
        marker = getattr(self, "_mark_disconnected", None)
        if callable(marker):
            marker()

    def _restricted_handler(self):
        handler = getattr(self, "_message_handler", None)
        if not callable(handler) or getattr(handler, "wb_restricted", False) is not True:
            return None
        return handler

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        """Validate prerequisites and start the background long-poll loop."""
        if self._restricted_handler() is None:
            raise RuntimeError(
                "workdashboard requires a dedicated message handler marked "
                "with wb_restricted=True"
            )
        if aiohttp is None:
            raise RuntimeError("workdashboard requires aiohttp")
        if _read_agent_key() is None:
            raise RuntimeError("workdashboard agent key is missing")

        task = self._loop_task
        if task is not None and not task.done():
            return True

        self._closing = False
        self._running = True
        self._mark_adapter_connected()
        self._loop_task = asyncio.create_task(self._poll())
        return True

    async def _poll(self) -> None:
        """Long-poll the relay until disconnected, with bounded backoff."""
        backoff = _BACKOFF_INITIAL_SECONDS
        try:
            self._timeout = aiohttp.ClientTimeout(
                total=_REQUEST_TIMEOUT_SECONDS,
                connect=_CONNECT_TIMEOUT_SECONDS,
                sock_connect=_CONNECT_TIMEOUT_SECONDS,
                sock_read=_REQUEST_TIMEOUT_SECONDS,
            )
            if self._session is None or getattr(self._session, "closed", False):
                self._session = aiohttp.ClientSession(
                    trust_env=False,
                    timeout=self._timeout,
                )

            while not self._closing:
                try:
                    key = _read_agent_key()
                    if key is None:
                        raise RuntimeError("workdashboard agent key is missing")
                    job = await self._take_job(key)
                    if job is None:
                        backoff = _BACKOFF_INITIAL_SECONDS
                        continue
                    await self._process_job(job, key)
                    backoff = _BACKOFF_INITIAL_SECONDS
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    if self._closing:
                        break
                    logger.warning(
                        "workdashboard: relay loop error (%s); retrying in %.1fs",
                        type(exc).__name__,
                        backoff,
                    )
                    try:
                        await asyncio.sleep(backoff)
                    except asyncio.CancelledError:
                        raise
                    backoff = min(backoff * 2.0, _BACKOFF_MAX_SECONDS)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if not self._closing:
                logger.warning(
                    "workdashboard: poll loop stopped (%s)",
                    type(exc).__name__,
                )
        finally:
            self._running = False
            self._clear_active()
            await self._close_session()
            current = asyncio.current_task()
            if self._loop_task is current:
                self._loop_task = None
            self._mark_adapter_disconnected()

    async def disconnect(self) -> None:
        """Cancel the relay loop and release HTTP resources."""
        self._closing = True
        self._running = False

        task = self._loop_task
        current = asyncio.current_task()
        if task is not None and task is not current:
            if not task.done():
                task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
            if self._loop_task is task:
                self._loop_task = None
        elif task is None:
            self._loop_task = None

        self._clear_active()
        await self._close_session()
        self._mark_adapter_disconnected()

    async def _close_session(self) -> None:
        session = self._session
        self._session = None
        self._timeout = None
        if session is None:
            return
        close = getattr(session, "close", None)
        if not callable(close):
            return
        try:
            result = close()
            if inspect.isawaitable(result):
                await result
        except Exception:
            pass

    # -- relay transport -----------------------------------------------------

    async def _post_json(
        self,
        url: str,
        payload: dict[str, Any],
        key: str,
        *,
        parse_json: bool,
    ) -> tuple[int, Any]:
        session = self._session
        if session is None or getattr(session, "closed", False):
            raise RuntimeError("workdashboard session is not open")

        request = session.post(
            url,
            json=payload,
            headers={"Authorization": f"Bearer {key}"},
            allow_redirects=False,
            timeout=self._timeout,
        )
        response = None
        entered = False
        try:
            if hasattr(request, "__aenter__") and hasattr(request, "__aexit__"):
                response = await request.__aenter__()
                entered = True
            else:
                response = request
                if inspect.isawaitable(response):
                    response = await response
            status = int(getattr(response, "status", 0))
            data = None
            if parse_json and status == 200:
                json_method = getattr(response, "json", None)
                if not callable(json_method):
                    raise RuntimeError("relay response has no json body")
                data = json_method()
                if inspect.isawaitable(data):
                    data = await data
            return status, data
        finally:
            if entered:
                try:
                    await request.__aexit__(None, None, None)
                except Exception:
                    pass
            elif response is not None:
                for name in ("release", "close"):
                    method = getattr(response, name, None)
                    if not callable(method):
                        continue
                    try:
                        result = method()
                        if inspect.isawaitable(result):
                            await result
                    except Exception:
                        pass
                    break

    async def _take_job(self, key: str) -> Optional[dict[str, Any]]:
        status, data = await self._post_json(
            _TAKE_URL, {}, key, parse_json=True
        )
        if status == 204:
            return None
        if status != 200:
            raise RuntimeError(f"take rejected with status {status}")
        if not isinstance(data, dict):
            raise RuntimeError("invalid take response")
        job_id = data.get("id")
        session = data.get("session")
        if not _valid_job_id(job_id):
            raise RuntimeError("invalid job id")
        if not _valid_session(session):
            raise RuntimeError("invalid job session")
        return data

    async def push_catalog(self, payload: dict[str, Any]) -> bool:
        key = _read_agent_key()
        if key is None:
            return False
        try:
            status, _ = await self._post_json(
                _CATALOG_URL, payload, key, parse_json=False
            )
        except asyncio.CancelledError:
            raise
        except Exception:
            return False
        return status == 200

    async def _process_job(self, job: dict[str, Any], key: str) -> None:
        job_id = job["id"]
        session = job["session"]
        self._active_job_id = job_id
        self._active_chat_id = session
        cap = job.get('wb_capability') or 'restricted'
        ttl = 240.0 if cap == 'learning_generate' else (95.0 if cap == 'work_assist' else _TASK_TTL_SECONDS)
        self._active_deadline = time.monotonic() + ttl
        self._active_replied = False
        try:
            source = self.build_source(
                chat_id=session, user_id=_OWNER_USER_ID, chat_type="dm"
            )
            event = MessageEvent(
                text=_DEFAULT_MESSAGE_TEXT,
                source=source,
                raw_message=job,
                message_id=job_id,
            )
            handler = self._restricted_handler()
            if handler is None:
                raise RuntimeError("restricted handler is not available")
            try:
                response = await handler(event)
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                logger.warning(
                    "workdashboard: restricted handler failed (%s)",
                    type(exc).__name__,
                )
                return
            if isinstance(response, str):
                await self.send(session, response)
        finally:
            self._clear_active()

    def _clear_active(self) -> None:
        self._active_job_id = None
        self._active_chat_id = None
        self._active_deadline = 0.0
        self._active_replied = False

    def _active_allowed(self, chat_id: str) -> bool:
        if self._closing or not self._connected:
            return False
        if self._active_job_id is None or self._active_chat_id is None:
            return False
        if time.monotonic() >= self._active_deadline:
            return False
        if not isinstance(chat_id, str) or chat_id != self._active_chat_id:
            return False
        return True

    # -- base adapter contract ----------------------------------------------

    async def get_chat_info(self, chat_id: str) -> dict[str, Any]:
        if not self._active_allowed(chat_id):
            raise PermissionError(
                "workdashboard chat is only available for the active task"
            )
        return {
            "name": "Work Dashboard",
            "type": "dm",
            "chat_id": self._active_chat_id,
        }

    async def send(
        self,
        chat_id: str,
        content: str,
        reply_to: Optional[str] = None,
        metadata: Optional[dict[str, Any]] = None,
    ) -> SendResult:
        if not self._active_allowed(chat_id):
            return SendResult(
                success=False,
                error="workdashboard send is only allowed for the active task",
            )
        if self._active_replied:
            return SendResult(success=False, error="workdashboard task already replied")
        if not isinstance(content, str):
            return SendResult(success=False, error="workdashboard content must be text")
        if len(content) > _MAX_REPLY_CHARS:
            return SendResult(success=False, error="workdashboard content too long")
        key = _read_agent_key()
        if key is None:
            return SendResult(success=False, error="workdashboard agent key is missing")
        session = self._session
        if session is None or getattr(session, "closed", False):
            return SendResult(success=False, error="workdashboard session is not open")

        job_id = self._active_job_id
        active_chat_id = self._active_chat_id
        if job_id is None or active_chat_id is None:
            return SendResult(success=False, error="workdashboard task is not active")
        self._active_replied = True
        try:
            status, _ = await self._post_json(
                _REPLY_URL,
                {"id": job_id, "session": active_chat_id, "text": content},
                key,
                parse_json=False,
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            return SendResult(
                success=False,
                error=f"workdashboard reply transport failed ({type(exc).__name__})",
            )
        if status == 200:
            return SendResult(success=True, message_id=job_id)
        return SendResult(
            success=False,
            error=f"workdashboard reply rejected with status {status}",
        )
