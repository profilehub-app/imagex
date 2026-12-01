"""Discover a text-generation model from the configured Gemini account."""
import re

# Prefer ordinary stable text models over preview or specialist endpoints.
_SPECIALIZED = frozenset({
    "audio", "tts", "live", "image", "embedding", "robotics", "computer",
    "video", "deep", "research", "aqa",
})


def select_generation_models(models):
    ranked = {}
    for model in models:
        name = getattr(model, "name", None)
        methods = getattr(model, "supported_actions", None) or ()
        if not isinstance(name, str) or not re.fullmatch(r"models/[A-Za-z0-9._-]+", name):
            continue
        if "generateContent" not in methods:
            continue
        parts = set(re.split(r"[._-]", name.split("/", 1)[1].lower()))
        if parts & _SPECIALIZED:
            continue
        ranked[name] = (
            bool(parts & {"preview", "exp", "experimental", "latest"}),
            "flash" not in parts,
            "lite" in parts,
            name,
        )
    return sorted(ranked, key=ranked.get)
