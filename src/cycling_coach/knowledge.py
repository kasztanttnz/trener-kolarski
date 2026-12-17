"""Access to the cycling-training skill knowledge base (references/ and assets/)."""

from __future__ import annotations

from pathlib import Path

from .config import settings


def _files() -> dict[str, Path]:
    out: dict[str, Path] = {}
    for sub in ("references", "assets"):
        d = settings.knowledge_dir / sub
        if d.is_dir():
            for f in sorted(d.glob("*.md")):
                out[f.stem] = f
    return out


def index() -> str:
    files = _files()
    if not files:
        return "(knowledge base not found)"
    lines = []
    for name, path in files.items():
        first = next((l.strip("# ").strip() for l in path.read_text().splitlines() if l.strip()), name)
        lines.append(f"- {name}: {first}")
    return "\n".join(lines)


def quick_reference() -> str:
    f = _files().get("quick-reference")
    return f.read_text() if f else ""


def read(topic: str) -> str:
    files = _files()
    f = files.get(topic.strip().removesuffix(".md"))
    if not f:
        return f"Unknown topic {topic!r}. Available: {', '.join(files)}"
    return f.read_text()
