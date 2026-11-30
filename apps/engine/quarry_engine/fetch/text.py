"""Turning a fetched page into the text a model reads, and recognising pages we must not read (bot walls, empty JavaScript shells)."""

from __future__ import annotations

import re
from dataclasses import dataclass

from selectolax.lexbor import LexborHTMLParser

_DROP = ("script", "style", "noscript", "template", "svg", "iframe", "canvas", "form", "nav", "footer", "aside")
_WS = re.compile(r"[ \t\r\f\v]+")
_NL = re.compile(r"\n{3,}")

# A page that asks us to prove we are human is a bot wall. We stop; we never try to get past it.
_BOT_WALL = re.compile(
    r"(verify (that )?you are (a )?human|are you a robot|captcha|access denied|attention required|checking your browser|"
    r"unusual traffic|enable javascript and cookies to continue|ddos protection by|request blocked|please complete the security check)",
    re.IGNORECASE,
)
_NEEDS_JS = re.compile(
    r"(enable javascript|requires javascript|javascript is (required|disabled)|you need to enable javascript)", re.IGNORECASE
)


@dataclass(frozen=True)
class PageText:
    title: str
    description: str
    text: str


def html_to_text(html: str, max_chars: int = 20_000) -> PageText:
    tree = LexborHTMLParser(html)
    title_node = tree.css_first("title")
    title = (title_node.text(strip=True) if title_node else "")[:300]
    meta = tree.css_first('meta[name="description"]')
    description = (meta.attributes.get("content") or "").strip()[:500] if meta else ""
    for tag in _DROP:
        for node in tree.css(tag):
            node.decompose()
    body = tree.body
    raw = body.text(separator="\n", strip=True) if body else tree.text(separator="\n", strip=True)
    text = _NL.sub("\n\n", _WS.sub(" ", raw)).strip()
    return PageText(title=title, description=description, text=text[:max_chars])


def looks_like_bot_wall(status: int, text: str) -> bool:
    if status in (401, 403, 407, 429):
        return True
    # Real content pages are long; a short page that talks about captchas or blocked access is a wall.
    return len(text) < 4000 and bool(_BOT_WALL.search(text))


def needs_browser(text: str, html: str) -> bool:
    """A page with almost no readable text, or one that says it needs JavaScript, is an app shell: render it in a browser."""
    if len(text) < 400:
        return True
    return bool(_NEEDS_JS.search(html[:6000])) and len(text) < 1500
