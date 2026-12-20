"""Pure-Python, zero-disk in-memory remuxer from fragmented DASH MP4 to progressive M4A (faststart).

YouTube HTTP audio formats (itag 139/140) use fragmented DASH (`ftyp=dash`, `moof`/`mdat`, `sidx`,
`elst`, empty `stts`, no `mehd`). On iOS CoreMedia / AVFoundation this causes:
  1. Dozens of abort-and-restart ~160 KB Range requests (10+ s startup delay on LAN/Tailscale), and
  2. Doubled duration (~2x real length) with the second half silent when `mvhd` is non-zero, or
     even longer startup stalls when `mvhd` is zeroed to contradict `elst`/`sidx`.

Converting single-track AAC `m4a_dash` to a progressive `M4A ` container (`ftyp=M4A ` + `moov`
with exact `stts`/`stsc`/`stsz`/`stco` + single `mdat`) in RAM preserves the original AAC packets
bit-for-bit (zero transcoding, zero disk writes) and lets CoreMedia start in a single pass with
exact duration and seek.
"""
from __future__ import annotations

from collections import OrderedDict
import struct
import time
from typing import Iterator

MAX_REMUX_BYTES = 24 * 1024 * 1024
_REMUX_CACHE_MAX_ITEMS = 10
_REMUX_CACHE_MAX_BYTES = 80 * 1024 * 1024
_REMUX_CACHE_TTL_SEC = 1800.0
_SAMPLES_PER_CHUNK = 43  # ~1 second per chunk at 44.1 kHz / 1024 samples per AAC frame


def _iter_boxes(buf: bytes, start: int, end: int) -> Iterator[tuple[bytes, int, int, int]]:
    pos = start
    while pos + 8 <= end:
        size, btype = struct.unpack_from(">I4s", buf, pos)
        hdr = 8
        if size == 1:
            if pos + 16 > end:
                return
            size = struct.unpack_from(">Q", buf, pos + 8)[0]
            hdr = 16
        elif size == 0:
            size = end - pos
        if size < hdr or pos + size > end:
            return
        yield btype, pos, pos + hdr, pos + size
        pos += size


def _box(btype: bytes, payload: bytes) -> bytes:
    return struct.pack(">I4s", len(payload) + 8, btype) + payload


def _fullbox(btype: bytes, version: int, flags: int, payload: bytes) -> bytes:
    return _box(btype, struct.pack(">I", ((version & 0xFF) << 24) | (flags & 0xFFFFFF)) + payload)


def _find_child(buf: bytes, start: int, end: int, target: bytes) -> tuple[int, int, int] | None:
    for bt, s, p, e in _iter_boxes(buf, start, end):
        if bt == target:
            return s, p, e
    return None


def has_fragmented_dash_moov(prefix: bytes) -> bool | None:
    """Return True if prefix starts with a single-audio-track fragmented MP4 (`moov` with `mvex`).

    Returns False if the prefix is definitely not a candidate (non-MP4, non-fragmented, multi-track,
    or non-audio), and None if the `moov` box appears truncated and more prefix bytes are needed.
    """
    n = len(prefix)
    if n < 12:
        return None
    if prefix[4:8] != b"ftyp":
        return False
    ftyp_size = struct.unpack_from(">I", prefix, 0)[0]
    if ftyp_size < 16 or ftyp_size > 1024:
        return False
    if ftyp_size > n:
        return None
    pos = ftyp_size
    while pos + 8 <= n:
        size, btype = struct.unpack_from(">I4s", prefix, pos)
        header_len = 8
        if size == 1:
            if pos + 16 > n:
                return None
            size = struct.unpack_from(">Q", prefix, pos + 8)[0]
            header_len = 16
            if size < 16:
                return False
        elif size == 0:
            # Box extends to EOF; we cannot determine moov end from a prefix alone
            return None if btype == b"moov" else False
        elif size < 8:
            return False
        if btype == b"moov":
            moov_end = pos + size
            if moov_end > n:
                return None
            moov_p = pos + header_len
            if _find_child(prefix, moov_p, moov_end, b"mvex") is None:
                return False
            traks = [b for b in _iter_boxes(prefix, moov_p, moov_end) if b[0] == b"trak"]
            if len(traks) != 1:
                return False
            _, _, trak_p, trak_e = traks[0]
            mdia = _find_child(prefix, trak_p, trak_e, b"mdia")
            if mdia is None:
                return False
            hdlr = _find_child(prefix, mdia[1], mdia[2], b"hdlr")
            if hdlr is None or hdlr[2] - hdlr[1] < 12:
                return False
            if prefix[hdlr[1] + 8 : hdlr[1] + 12] != b"soun":
                return False
            minf = _find_child(prefix, mdia[1], mdia[2], b"minf")
            if minf is not None:
                stbl = _find_child(prefix, minf[1], minf[2], b"stbl")
                if stbl is not None:
                    stts = _find_child(prefix, stbl[1], stbl[2], b"stts")
                    if stts is not None and stts[2] - stts[1] >= 8:
                        entry_count = struct.unpack_from(">I", prefix, stts[1] + 4)[0]
                        if entry_count != 0:
                            return False
            return True
        if btype in (b"moof", b"mdat", b"sidx"):
            # Encountered media data before moov
            return False
        if pos + size > n:
            return None
        pos += size
    return None


def remux_dash_mp4_to_progressive_m4a(data: bytes) -> bytes | None:
    """Remux a complete single-track fragmented DASH audio MP4 into progressive faststart M4A."""
    n = len(data)
    if n < 32 or n > MAX_REMUX_BYTES:
        return None
    top = list(_iter_boxes(data, 0, n))
    if not top or top[0][0] != b"ftyp":
        return None
    moov_box = next((b for b in top if b[0] == b"moov"), None)
    if moov_box is None:
        return None
    if not any(b[0] == b"moof" for b in top):
        return None

    _, _, moov_p, moov_e = moov_box
    mvex = _find_child(data, moov_p, moov_e, b"mvex")
    if mvex is None:
        return None
    traks = [b for b in _iter_boxes(data, moov_p, moov_e) if b[0] == b"trak"]
    if len(traks) != 1:
        return None

    trex_track_id = 1
    trex_sample_desc_idx = 1
    trex_default_dur = 0
    trex_default_size = 0
    trex_box = _find_child(data, mvex[1], mvex[2], b"trex")
    if trex_box is not None and trex_box[2] - trex_box[1] >= 24:
        trex_track_id, trex_sample_desc_idx, trex_default_dur, trex_default_size, _ = struct.unpack_from(
            ">IIIII", data, trex_box[1] + 4
        )

    _, _, trak_p, trak_e = traks[0]
    mdia = _find_child(data, trak_p, trak_e, b"mdia")
    if mdia is None:
        return None
    mdhd = _find_child(data, mdia[1], mdia[2], b"mdhd")
    hdlr = _find_child(data, mdia[1], mdia[2], b"hdlr")
    minf = _find_child(data, mdia[1], mdia[2], b"minf")
    if mdhd is None or hdlr is None or minf is None:
        return None
    if hdlr[2] - hdlr[1] < 12 or data[hdlr[1] + 8 : hdlr[1] + 12] != b"soun":
        return None

    mdhd_ver = data[mdhd[1]]
    if mdhd_ver == 0 and mdhd[2] - mdhd[1] >= 24:
        timescale = struct.unpack_from(">I", data, mdhd[1] + 12)[0]
        lang_pad = data[mdhd[1] + 20 : mdhd[1] + 24]
    elif mdhd_ver == 1 and mdhd[2] - mdhd[1] >= 36:
        timescale = struct.unpack_from(">I", data, mdhd[1] + 20)[0]
        lang_pad = data[mdhd[1] + 32 : mdhd[1] + 36]
    else:
        return None
    if timescale <= 0:
        return None

    stbl = _find_child(data, minf[1], minf[2], b"stbl")
    if stbl is None:
        return None
    stsd = _find_child(data, stbl[1], stbl[2], b"stsd")
    if stsd is None:
        return None
    stsd_raw = data[stsd[0] : stsd[2]]
    hdlr_raw = data[hdlr[0] : hdlr[2]]
    smhd = _find_child(data, minf[1], minf[2], b"smhd")
    smhd_raw = data[smhd[0] : smhd[2]] if smhd is not None else _fullbox(b"smhd", 0, 0, b"\x00\x00\x00\x00")
    dinf = _find_child(data, minf[1], minf[2], b"dinf")
    dinf_raw = (
        data[dinf[0] : dinf[2]]
        if dinf is not None
        else _box(b"dinf", _fullbox(b"dref", 0, 0, struct.pack(">I", 1) + _fullbox(b"url ", 0, 1, b"")))
    )

    sample_durations: list[int] = []
    sample_sizes: list[int] = []
    mdat_slices: list[tuple[int, int]] = []
    prev_mdat_end = -1
    cur_data_off = 0

    for idx, (bt, s, p, e) in enumerate(top):
        if bt != b"moof":
            continue
        trafs = [b for b in _iter_boxes(data, p, e) if b[0] == b"traf"]
        if len(trafs) != 1:
            return None
        _, _, traf_p, traf_e = trafs[0]
        tfhd = _find_child(data, traf_p, traf_e, b"tfhd")
        if tfhd is None or tfhd[2] - tfhd[1] < 8:
            return None
        tf_flags = int.from_bytes(data[tfhd[1] + 1 : tfhd[1] + 4], "big")
        pos = tfhd[1] + 4
        track_id = struct.unpack_from(">I", data, pos)[0]
        if track_id != trex_track_id:
            return None
        pos += 4
        base_data_offset = s if (tf_flags & 0x020000) else prev_mdat_end
        if tf_flags & 0x000001:
            if pos + 8 > tfhd[2]:
                return None
            base_data_offset = struct.unpack_from(">Q", data, pos)[0]
            pos += 8
        if tf_flags & 0x000002:
            if pos + 4 > tfhd[2] or struct.unpack_from(">I", data, pos)[0] != trex_sample_desc_idx:
                return None
            pos += 4
        def_dur = trex_default_dur
        if tf_flags & 0x000008:
            if pos + 4 > tfhd[2]:
                return None
            def_dur = struct.unpack_from(">I", data, pos)[0]
            pos += 4
        def_size = trex_default_size
        if tf_flags & 0x000010:
            if pos + 4 > tfhd[2]:
                return None
            def_size = struct.unpack_from(">I", data, pos)[0]
            pos += 4
        if tf_flags & 0x000020:
            pos += 4
        if base_data_offset < 0:
            base_data_offset = s

        truns = [b for b in _iter_boxes(data, traf_p, traf_e) if b[0] == b"trun"]
        if not truns:
            return None
        for trun_idx, (_, _, tr_p, tr_e) in enumerate(truns):
            if tr_e - tr_p < 8:
                return None
            tr_flags = int.from_bytes(data[tr_p + 1 : tr_p + 4], "big")
            tpos = tr_p + 4
            sample_count = struct.unpack_from(">I", data, tpos)[0]
            tpos += 4
            if tr_flags & 0x000001:
                if tpos + 4 > tr_e:
                    return None
                data_offset = struct.unpack_from(">i", data, tpos)[0]
                tpos += 4
                cur_data_off = base_data_offset + data_offset
            elif trun_idx == 0:
                cur_data_off = base_data_offset
            if tr_flags & 0x000004:
                if tpos + 4 > tr_e:
                    return None
                tpos += 4
            per_dur = bool(tr_flags & 0x000100)
            per_sz = bool(tr_flags & 0x000200)
            per_flags = bool(tr_flags & 0x000400)
            per_cto = bool(tr_flags & 0x000800)
            entry_bytes = 4 * (per_dur + per_sz + per_flags + per_cto)
            if tpos + sample_count * entry_bytes > tr_e:
                return None
            frag_start = cur_data_off
            for _ in range(sample_count):
                sdur = def_dur
                ssz = def_size
                if per_dur:
                    sdur = struct.unpack_from(">I", data, tpos)[0]
                    tpos += 4
                if per_sz:
                    ssz = struct.unpack_from(">I", data, tpos)[0]
                    tpos += 4
                if per_flags:
                    tpos += 4
                if per_cto:
                    tpos += 4
                if sdur <= 0 or ssz <= 0:
                    return None
                sample_durations.append(sdur)
                sample_sizes.append(ssz)
                cur_data_off += ssz
            frag_end = cur_data_off
            if frag_start < 0 or frag_end > n or frag_end < frag_start:
                return None
            if frag_end > frag_start:
                mdat_slices.append((frag_start, frag_end))
        if idx + 1 < len(top) and top[idx + 1][0] == b"mdat":
            prev_mdat_end = top[idx + 1][3]

    total_samples = len(sample_sizes)
    if total_samples == 0 or not mdat_slices:
        return None
    total_duration = sum(sample_durations)
    mdat_payload_size = sum(b - a for a, b in mdat_slices)
    if mdat_payload_size != sum(sample_sizes):
        return None

    stts_entries: list[tuple[int, int]] = []
    cur_dur = sample_durations[0]
    run_len = 1
    for d in sample_durations[1:]:
        if d == cur_dur:
            run_len += 1
        else:
            stts_entries.append((run_len, cur_dur))
            cur_dur = d
            run_len = 1
    stts_entries.append((run_len, cur_dur))
    stts_box = _fullbox(
        b"stts",
        0,
        0,
        struct.pack(">I", len(stts_entries)) + b"".join(struct.pack(">II", cnt, dur) for cnt, dur in stts_entries),
    )

    chunk_offsets_rel: list[int] = []
    stsc_runs: list[tuple[int, int, int]] = []
    rel = 0
    chunk_idx = 0
    sample_idx = 0
    sample_desc_idx = trex_sample_desc_idx if trex_sample_desc_idx and trex_sample_desc_idx > 0 else 1
    while sample_idx < total_samples:
        count = min(_SAMPLES_PER_CHUNK, total_samples - sample_idx)
        chunk_idx += 1
        chunk_offsets_rel.append(rel)
        if not stsc_runs or stsc_runs[-1][1] != count:
            stsc_runs.append((chunk_idx, count, sample_desc_idx))
        rel += sum(sample_sizes[sample_idx : sample_idx + count])
        sample_idx += count

    stsc_box = _fullbox(
        b"stsc",
        0,
        0,
        struct.pack(">I", len(stsc_runs)) + b"".join(struct.pack(">III", fc, spc, sdi) for fc, spc, sdi in stsc_runs),
    )
    if len(set(sample_sizes)) == 1:
        stsz_box = _fullbox(b"stsz", 0, 0, struct.pack(">II", sample_sizes[0], total_samples))
    else:
        stsz_box = _fullbox(
            b"stsz", 0, 0, struct.pack(">II", 0, total_samples) + struct.pack(f">{total_samples}I", *sample_sizes)
        )

    ftyp_box = _box(b"ftyp", b"M4A \x00\x00\x00\x00M4A mp42isom\x00\x00\x00\x00")
    use_v1 = total_duration > 0xFFFFFFFF
    matrix = struct.pack(">9I", 0x00010000, 0, 0, 0, 0x00010000, 0, 0, 0, 0x40000000)

    def _build_moov(chunk_offsets_abs: list[int]) -> bytes:
        stco_box = _fullbox(
            b"stco",
            0,
            0,
            struct.pack(">I", len(chunk_offsets_abs)) + struct.pack(f">{len(chunk_offsets_abs)}I", *chunk_offsets_abs),
        )
        stbl_box = _box(b"stbl", stsd_raw + stts_box + stsc_box + stsz_box + stco_box)
        minf_box = _box(b"minf", smhd_raw + dinf_raw + stbl_box)
        if use_v1:
            mdhd_box = _fullbox(b"mdhd", 1, 0, struct.pack(">QQIQ", 0, 0, timescale, total_duration) + lang_pad)
            mvhd_box = _fullbox(
                b"mvhd",
                1,
                0,
                struct.pack(">QQIQ", 0, 0, timescale, total_duration)
                + struct.pack(">IH", 0x00010000, 0x0100)
                + b"\x00" * 10
                + matrix
                + b"\x00" * 24
                + struct.pack(">I", 2),
            )
            tkhd_box = _fullbox(
                b"tkhd",
                1,
                3,
                struct.pack(">QQII", 0, 0, 1, 0)
                + struct.pack(">Q", total_duration)
                + b"\x00" * 8
                + struct.pack(">HHHH", 0, 0, 0x0100, 0)
                + matrix
                + struct.pack(">II", 0, 0),
            )
        else:
            mdhd_box = _fullbox(b"mdhd", 0, 0, struct.pack(">IIII", 0, 0, timescale, total_duration) + lang_pad)
            mvhd_box = _fullbox(
                b"mvhd",
                0,
                0,
                struct.pack(">IIII", 0, 0, timescale, total_duration)
                + struct.pack(">IH", 0x00010000, 0x0100)
                + b"\x00" * 10
                + matrix
                + b"\x00" * 24
                + struct.pack(">I", 2),
            )
            tkhd_box = _fullbox(
                b"tkhd",
                0,
                3,
                struct.pack(">IIIII", 0, 0, 1, 0, total_duration)
                + b"\x00" * 8
                + struct.pack(">HHHH", 0, 0, 0x0100, 0)
                + matrix
                + struct.pack(">II", 0, 0),
            )
        mdia_box = _box(b"mdia", mdhd_box + hdlr_raw + minf_box)
        trak_box = _box(b"trak", tkhd_box + mdia_box)
        return _box(b"moov", mvhd_box + trak_box)

    dummy_moov = _build_moov([0] * len(chunk_offsets_rel))
    mdat_data_start = len(ftyp_box) + len(dummy_moov) + 8
    if mdat_data_start + mdat_payload_size > 0xFFFFFFFF:
        return None
    final_moov = _build_moov([mdat_data_start + off for off in chunk_offsets_rel])
    if len(final_moov) != len(dummy_moov):
        return None

    out = bytearray(len(ftyp_box) + len(final_moov) + 8 + mdat_payload_size)
    pos = 0
    out[pos : pos + len(ftyp_box)] = ftyp_box
    pos += len(ftyp_box)
    out[pos : pos + len(final_moov)] = final_moov
    pos += len(final_moov)
    struct.pack_into(">I4s", out, pos, 8 + mdat_payload_size, b"mdat")
    pos += 8
    for a, b in mdat_slices:
        out[pos : pos + (b - a)] = data[a:b]
        pos += b - a
    return bytes(out)


class RemuxedM4aCache:
    """Bounded in-memory LRU cache (items, total bytes, and TTL) for progressive M4A buffers."""

    def __init__(
        self,
        *,
        max_items: int = _REMUX_CACHE_MAX_ITEMS,
        max_bytes: int = _REMUX_CACHE_MAX_BYTES,
        ttl_sec: float = _REMUX_CACHE_TTL_SEC,
    ) -> None:
        self._max_items = max_items
        self._max_bytes = max_bytes
        self._ttl_sec = ttl_sec
        self._entries: OrderedDict[str, tuple[float, bytes]] = OrderedDict()
        self._total_bytes = 0

    def get(self, key: str) -> bytes | None:
        hit = self._entries.get(key)
        if hit is None:
            return None
        expires_at, data = hit
        if expires_at <= time.monotonic():
            self.pop(key)
            return None
        self._entries.move_to_end(key)
        return data

    def put(self, key: str, data: bytes) -> None:
        size = len(data)
        if size > self._max_bytes:
            return
        if key in self._entries:
            self.pop(key)
        self._entries[key] = (time.monotonic() + self._ttl_sec, data)
        self._total_bytes += size
        while len(self._entries) > self._max_items or self._total_bytes > self._max_bytes:
            _, (_, evicted) = self._entries.popitem(last=False)
            self._total_bytes -= len(evicted)

    def pop(self, key: str) -> None:
        old = self._entries.pop(key, None)
        if old is not None:
            self._total_bytes -= len(old[1])

    def clear(self) -> None:
        self._entries.clear()
        self._total_bytes = 0
