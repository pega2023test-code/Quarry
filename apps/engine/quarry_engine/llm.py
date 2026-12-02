"""Talking to a language model, through LiteLLM, with the key the API handed us for this job.

`complete_json` asks for JSON, validates it against a pydantic model and retries once or twice with the validation error
fed back to the model: a malformed answer is repaired or fails cleanly, it never reaches a plan.
"""

from __future__ import annotations

import json
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Literal, TypeVar

import litellm
from pydantic import BaseModel, ValidationError

from quarry_engine.costs import CostRecorder
from quarry_engine.credentials import CredentialClient

log = logging.getLogger("quarry.llm")
M = TypeVar("M", bound=BaseModel)
Role = Literal["strong", "fast"]

# Our provider ids -> LiteLLM's model prefix.
_PREFIX = {"anthropic": "anthropic", "openai": "openai", "gemini": "gemini", "openrouter": "openrouter"}


class LlmError(Exception):
    """The model did not give a usable answer. The message is plain words for the person."""


@dataclass(frozen=True)
class Completion:
    text: str
    input_tokens: int
    output_tokens: int


Completer = Callable[..., Awaitable[Completion]]


def litellm_model_id(provider: str, model: str) -> str:
    """The id LiteLLM expects: "anthropic/<model>", "openrouter/<vendor>/<model>", ..."""
    prefix = _PREFIX.get(provider)
    if prefix is None:
        raise LlmError("This AI provider is not supported yet.")
    return model if model.startswith(f"{prefix}/") and prefix != "openrouter" else f"{prefix}/{model}"


async def _litellm_complete(*, model: str, api_key: str, system: str, user: str, max_tokens: int, json_mode: bool) -> Completion:
    kwargs: dict[str, Any] = {
        "model": model,
        "api_key": api_key,
        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
        "max_tokens": max_tokens,
        "temperature": 0.2,
        "timeout": 90,
    }
    if json_mode:
        kwargs["response_format"] = {"type": "json_object"}
    resp = await litellm.acompletion(**kwargs)
    usage = getattr(resp, "usage", None)
    return Completion(
        text=resp.choices[0].message.content or "",
        input_tokens=int(getattr(usage, "prompt_tokens", 0) or 0),
        output_tokens=int(getattr(usage, "completion_tokens", 0) or 0),
    )


_FENCE = re.compile(r"^```(?:json)?\s*|\s*```$", re.IGNORECASE)


def extract_json(text: str) -> Any:
    """The JSON in a model answer, tolerating a code fence or a sentence around it."""
    s = _FENCE.sub("", text.strip())
    try:
        return json.loads(s)
    except json.JSONDecodeError:
        start, end = s.find("{"), s.rfind("}")
        if start != -1 and end > start:
            return json.loads(s[start : end + 1])
        raise


def salvage_truncated_json(text: str) -> Any:
    """The complete part of a JSON answer that was cut off (the model ran out of room). Keeps everything up to the last closed object or
    list and closes what is still open, so a page that produced 11 whole leads and half a twelfth still yields the 11. Raises
    JSONDecodeError when nothing usable is there."""
    s = _FENCE.sub("", text.strip())
    start = s.find("{")
    if start == -1:
        raise json.JSONDecodeError("no json found", s, 0)
    s = s[start:]
    stack: list[str] = []
    in_str = escaped = False
    best: tuple[int, list[str]] | None = None
    for i, ch in enumerate(s):
        if in_str:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "{[":
            stack.append("}" if ch == "{" else "]")
        elif ch in "}]":
            if not stack:
                break
            stack.pop()
            if stack:  # a container just closed inside another one: everything up to here is whole
                best = (i + 1, list(stack))
    if best is None:
        raise json.JSONDecodeError("nothing complete to keep", s, 0)
    end, open_ = best
    return json.loads(s[:end] + "".join(reversed(open_)))


class Llm:
    def __init__(
        self,
        creds: CredentialClient,
        costs: CostRecorder,
        settings: dict[str, Any],
        completer: Completer = _litellm_complete,
    ) -> None:
        self._creds = creds
        self._costs = costs
        self._settings = settings
        self._complete = completer

    async def complete_json(
        self, role: Role, system: str, user: str, schema: type[M], *, max_tokens: int = 3000, attempts: int = 3, salvage: bool = False
    ) -> M:
        """`salvage`: when the answer is cut off, keep what is complete (for answers that are lists of records) instead of asking again."""
        cred = await self._creds.get("llm", role=role)
        override = self._settings["modelStrong" if role == "strong" else "modelFast"]
        # A pinned model applies to a customer's OWN key. On the platform's key the platform's routing and cost controls decide.
        model_name = override if override != "auto" and cred.source != "platform" else cred.model
        if not model_name:
            raise LlmError("No AI model is available. Check your AI connection under Integrations.")
        model = litellm_model_id(cred.provider, model_name)
        api_key = cred.secret.get("apiKey", "")
        schema_text = json.dumps(schema.model_json_schema())
        sys_prompt = f"{system}\n\nReply with ONE JSON object only, no prose, matching this JSON Schema:\n{schema_text}"
        prompt = user
        last_error = ""
        for _ in range(attempts):
            try:
                out = await self._complete(
                    model=model, api_key=api_key, system=sys_prompt, user=prompt, max_tokens=max_tokens, json_mode=True
                )
            except Exception as exc:  # noqa: BLE001 - provider errors vary widely; never show their text
                # For the operator's log only (the browser gets the plain sentence below). The key is removed from the text first.
                detail = str(exc).replace(api_key, "[key]") if api_key else str(exc)
                log.error("model call failed: %s (model %s, status %s): %s", type(exc).__name__, model, getattr(exc, "status_code", "?"), detail[:300])
                raise LlmError("The AI provider did not answer. Please try again in a moment.") from exc
            await self._costs.record_llm(cred.provider, out.input_tokens, out.output_tokens)
            try:
                try:
                    data = extract_json(out.text)
                except json.JSONDecodeError:
                    if not salvage:
                        raise
                    data = salvage_truncated_json(out.text)
                    log.warning("model answer was cut off; kept the complete part")
                return schema.model_validate(data)
            except (json.JSONDecodeError, ValidationError) as exc:
                last_error = str(exc)[:600]
                prompt = (
                    f"{user}\n\nYour previous answer was not valid ({last_error}). It may have been too long. "
                    "Answer again with corrected JSON only, shorter: fewer records and short quotes."
                )
        log.error("model answer invalid after %s attempts: %s", attempts, last_error)
        raise LlmError("The AI gave an answer we could not use. Please try again.")
