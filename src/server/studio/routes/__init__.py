"""IMAGEX Studio FastAPI route modules."""
from __future__ import annotations

from .codecs_routes import codecs_router
from .color_routes import color_router
from .media_bin_routes import media_bin_router
from .projects_render_routes import projects_render_router
from .restoration_speed_routes import restoration_speed_router
from .system_routes import studio_router
from .tracking_stabilize_routes import tracking_stabilize_router

_MOUNTED_FLAG = "_imagex_studio_s1_subrouters_mounted"
if not getattr(studio_router, _MOUNTED_FLAG, False):
    studio_router.include_router(codecs_router)
    studio_router.include_router(media_bin_router)
    setattr(studio_router, _MOUNTED_FLAG, True)

_MOUNTED_FLAG_S2 = "_imagex_studio_s2_subrouters_mounted"
if not getattr(studio_router, _MOUNTED_FLAG_S2, False):
    studio_router.include_router(projects_render_router)
    setattr(studio_router, _MOUNTED_FLAG_S2, True)

_MOUNTED_FLAG_S3 = "_imagex_studio_s3_subrouters_mounted"
if not getattr(studio_router, _MOUNTED_FLAG_S3, False):
    studio_router.include_router(color_router)
    studio_router.include_router(tracking_stabilize_router)
    studio_router.include_router(restoration_speed_router)
    setattr(studio_router, _MOUNTED_FLAG_S3, True)

__all__ = [
    "studio_router",
    "codecs_router",
    "media_bin_router",
    "projects_render_router",
    "color_router",
    "tracking_stabilize_router",
    "restoration_speed_router",
]
