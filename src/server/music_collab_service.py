"""Collaborative LAN Playlist Service with ACL, Invites & Optimistic Locking 409 (Phase 13 / U9)."""
from __future__ import annotations

import json
import secrets
from time import time
from typing import Any, Callable

from .music_library import MusicLibrary

MAX_COLLAB_ITEMS = 1000


class RevisionConflictError(Exception):
    """Raised when `expected_revision` does not match the current persisted revision (HTTP 409)."""

    def __init__(self, current_revision: int) -> None:
        super().__init__(f"revision_conflict:{current_revision}")
        self.current_revision = current_revision


class CollabForbiddenError(PermissionError):
    """Raised when actor lacks owner/editor permissions."""


class CollabNotFoundError(KeyError):
    """Raised when collaborative playlist or invite is missing/expired."""


class MusicCollabService:
    """SQLite v5-backed LAN playlist collaboration engine."""

    def __init__(self, library_factory: Callable[[], MusicLibrary]) -> None:
        self._library_factory = library_factory

    def enable_collaboration(
        self,
        *,
        playlist_id: str,
        owner_id: str,
        owner_name: str,
        title: str,
        description: str = "",
        items: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        lib = self._library_factory()
        now = time()
        clean_items = list(items or [])[:MAX_COLLAB_ITEMS]
        with lib._transaction() as db:
            existing = db.execute(
                "SELECT revision, owner_id FROM playlist_revisions WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()
            if existing is None:
                db.execute(
                    """INSERT INTO playlist_revisions
                       (playlist_id, owner_id, title, description, revision, items_json, updated_at)
                       VALUES (?, ?, ?, ?, 1, ?, ?)""",
                    (
                        playlist_id,
                        owner_id,
                        title.strip()[:160] or "Playlist",
                        description.strip()[:500],
                        json.dumps(clean_items, separators=(",", ":")),
                        now,
                    ),
                )
                db.execute(
                    """INSERT OR REPLACE INTO playlist_collaborators
                       (playlist_id, collaborator_id, display_name, role, joined_at)
                       VALUES (?, ?, ?, 'owner', ?)""",
                    (playlist_id, owner_id, owner_name.strip()[:60] or "Owner", now),
                )
                db.execute(
                    """INSERT INTO playlist_activity_log
                       (playlist_id, actor_id, actor_name, action, detail, created_at)
                       VALUES (?, ?, ?, 'enabled', ?, ?)""",
                    (playlist_id, owner_id, owner_name.strip()[:60] or "Owner", title.strip()[:160], now),
                )
        return self.get_state(playlist_id)

    def get_state(self, playlist_id: str) -> dict[str, Any]:
        lib = self._library_factory()
        now = time()
        with lib._transaction(write=False) as db:
            row = db.execute(
                "SELECT * FROM playlist_revisions WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()
            if row is None:
                raise CollabNotFoundError("collab_playlist_not_found")
            collabs = [
                dict(r)
                for r in db.execute(
                    """SELECT collaborator_id, display_name, role, joined_at
                       FROM playlist_collaborators
                       WHERE playlist_id = ?
                       ORDER BY joined_at ASC""",
                    (playlist_id,),
                ).fetchall()
            ]
            invites = [
                dict(r)
                for r in db.execute(
                    """SELECT invite_code, role, created_by, expires_at
                       FROM playlist_invites
                       WHERE playlist_id = ? AND revoked = 0 AND expires_at > ?
                       ORDER BY expires_at DESC""",
                    (playlist_id, now),
                ).fetchall()
            ]
            activity = [
                dict(r)
                for r in db.execute(
                    """SELECT id, actor_id, actor_name, action, detail, created_at
                       FROM playlist_activity_log
                       WHERE playlist_id = ?
                       ORDER BY id DESC LIMIT 30""",
                    (playlist_id,),
                ).fetchall()
            ]
        return {
            "playlist_id": row["playlist_id"],
            "owner_id": row["owner_id"],
            "title": row["title"],
            "description": row["description"],
            "revision": int(row["revision"]),
            "items": json.loads(row["items_json"] or "[]"),
            "updated_at": row["updated_at"],
            "collaborators": collabs,
            "invites": invites,
            "activity": activity,
        }

    def create_invite(
        self,
        *,
        playlist_id: str,
        actor_id: str,
        role: str = "editor",
        ttl_hours: int = 24,
    ) -> dict[str, Any]:
        if role not in ("editor", "viewer"):
            raise ValueError("invalid_role")
        lib = self._library_factory()
        now = time()
        expires_at = now + max(1, min(168, ttl_hours)) * 3600
        code = secrets.token_urlsafe(12)
        with lib._transaction() as db:
            row = db.execute(
                "SELECT owner_id FROM playlist_revisions WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()
            if row is None:
                raise CollabNotFoundError("collab_playlist_not_found")
            if row["owner_id"] != actor_id:
                raise CollabForbiddenError("owner_required")
            db.execute(
                """INSERT INTO playlist_invites
                   (invite_code, playlist_id, role, created_by, expires_at, revoked)
                   VALUES (?, ?, ?, ?, ?, 0)""",
                (code, playlist_id, role, actor_id, expires_at),
            )
        return {
            "invite_code": code,
            "playlist_id": playlist_id,
            "role": role,
            "expires_at": expires_at,
        }

    def revoke_invite(self, *, playlist_id: str, invite_code: str, actor_id: str) -> None:
        lib = self._library_factory()
        with lib._transaction() as db:
            row = db.execute(
                "SELECT owner_id FROM playlist_revisions WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()
            if row is None:
                raise CollabNotFoundError("collab_playlist_not_found")
            if row["owner_id"] != actor_id:
                raise CollabForbiddenError("owner_required")
            db.execute(
                "UPDATE playlist_invites SET revoked = 1 WHERE playlist_id = ? AND invite_code = ?",
                (playlist_id, invite_code),
            )

    def join_by_invite(
        self,
        *,
        invite_code: str,
        collaborator_id: str,
        display_name: str,
    ) -> dict[str, Any]:
        lib = self._library_factory()
        now = time()
        with lib._transaction() as db:
            inv = db.execute(
                """SELECT playlist_id, role, expires_at, revoked
                   FROM playlist_invites
                   WHERE invite_code = ?""",
                (invite_code,),
            ).fetchone()
            if inv is None or inv["revoked"] or inv["expires_at"] <= now:
                raise CollabNotFoundError("invite_invalid_or_expired")
            playlist_id = inv["playlist_id"]
            role = inv["role"]
            existing_collab = db.execute(
                "SELECT role FROM playlist_collaborators WHERE playlist_id = ? AND collaborator_id = ?",
                (playlist_id, collaborator_id),
            ).fetchone()
            final_role = "owner" if (existing_collab and existing_collab["role"] == "owner") else role
            clean_name = display_name.strip()[:60] or "Guest"
            db.execute(
                """INSERT OR REPLACE INTO playlist_collaborators
                   (playlist_id, collaborator_id, display_name, role, joined_at)
                   VALUES (?, ?, ?, ?, ?)""",
                (playlist_id, collaborator_id, clean_name, final_role, now),
            )
            db.execute(
                """INSERT INTO playlist_activity_log
                   (playlist_id, actor_id, actor_name, action, detail, created_at)
                   VALUES (?, ?, ?, 'joined', ?, ?)""",
                (playlist_id, collaborator_id, clean_name, final_role, now),
            )
        return self.get_state(playlist_id)

    def mutate_items(
        self,
        *,
        playlist_id: str,
        actor_id: str,
        actor_name: str,
        expected_revision: int,
        action: str,
        item: dict[str, Any] | None = None,
        entry_id: str | None = None,
        from_index: int | None = None,
        to_index: int | None = None,
    ) -> dict[str, Any]:
        lib = self._library_factory()
        now = time()
        clean_actor = actor_name.strip()[:60] or "Member"
        with lib._transaction() as db:
            row = db.execute(
                "SELECT revision, items_json FROM playlist_revisions WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()
            if row is None:
                raise CollabNotFoundError("collab_playlist_not_found")
            collab = db.execute(
                "SELECT role FROM playlist_collaborators WHERE playlist_id = ? AND collaborator_id = ?",
                (playlist_id, actor_id),
            ).fetchone()
            if collab is None or collab["role"] not in ("owner", "editor"):
                raise CollabForbiddenError("editor_role_required")

            current_rev = int(row["revision"])
            if current_rev != expected_revision:
                raise RevisionConflictError(current_rev)

            items: list[dict[str, Any]] = json.loads(row["items_json"] or "[]")
            detail = ""
            if action == "add":
                if not item or len(items) >= MAX_COLLAB_ITEMS:
                    raise ValueError("invalid_add_item")
                entry = {
                    **item,
                    "entry_id": str(item.get("entry_id") or secrets.token_hex(8)),
                    "added_by": clean_actor,
                    "added_at": now,
                }
                items.append(entry)
                detail = str(entry.get("title") or entry["entry_id"])[:120]
            elif action == "remove":
                if not entry_id:
                    raise ValueError("entry_id_required")
                before = len(items)
                items = [it for it in items if str(it.get("entry_id")) != entry_id]
                if len(items) == before:
                    raise CollabNotFoundError("entry_not_found")
                detail = entry_id[:64]
            elif action == "reorder":
                if (
                    from_index is None
                    or to_index is None
                    or not (0 <= from_index < len(items))
                    or not (0 <= to_index < len(items))
                ):
                    raise ValueError("invalid_reorder_indices")
                moved = items.pop(from_index)
                items.insert(to_index, moved)
                detail = f"{from_index}->{to_index}"
            else:
                raise ValueError("unsupported_action")

            next_rev = current_rev + 1
            db.execute(
                """UPDATE playlist_revisions
                   SET revision = ?, items_json = ?, updated_at = ?
                   WHERE playlist_id = ?""",
                (next_rev, json.dumps(items, separators=(",", ":")), now, playlist_id),
            )
            db.execute(
                """INSERT INTO playlist_activity_log
                   (playlist_id, actor_id, actor_name, action, detail, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (playlist_id, actor_id, clean_actor, action, detail, now),
            )
        return self.get_state(playlist_id)

    def remove_collaborator(
        self,
        *,
        playlist_id: str,
        actor_id: str,
        target_id: str,
    ) -> dict[str, Any]:
        lib = self._library_factory()
        with lib._transaction() as db:
            row = db.execute(
                "SELECT owner_id FROM playlist_revisions WHERE playlist_id = ?",
                (playlist_id,),
            ).fetchone()
            if row is None:
                raise CollabNotFoundError("collab_playlist_not_found")
            if row["owner_id"] != actor_id:
                raise CollabForbiddenError("owner_required")
            if target_id == row["owner_id"]:
                raise ValueError("cannot_remove_owner")
            db.execute(
                "DELETE FROM playlist_collaborators WHERE playlist_id = ? AND collaborator_id = ?",
                (playlist_id, target_id),
            )
        return self.get_state(playlist_id)
