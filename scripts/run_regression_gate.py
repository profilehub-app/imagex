#!/usr/bin/env python3
"""Unified Deterministic Regression Gate for ImageX (Phase 2).

Pure Python 3 standard library, Windows 11 compatible, zero repo pollution.
Executes guardrails, TypeScript typecheck, pytest, Node .cjs suites, and
existing esbuild-bundled .test.ts fixtures declared in scripts/regression_manifest.json.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = REPO_ROOT / "scripts" / "regression_manifest.json"
FRONTEND_DIR = REPO_ROOT / "frontend-mobile-preview"
TSC_BIN = FRONTEND_DIR / "node_modules" / "typescript" / "bin" / "tsc"
ESBUILD_MAIN = FRONTEND_DIR / "node_modules" / "esbuild" / "lib" / "main.js"

VALID_GROUPS = ("guardrails", "tsc", "pytest", "node", "ts")
PYTEST_PASSED_RE = re.compile(r"(\d+)\s+passed")


@dataclass
class SuiteResult:
    group: str
    path: str
    command_display: str
    passed: bool
    rc: int
    duration_s: float
    timed_out: bool = False
    tail_lines: list[str] = field(default_factory=list)
    meta: dict[str, Any] = field(default_factory=dict)


def _configure_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if callable(reconfigure):
            try:
                reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _build_env() -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONUTF8"] = "1"
    return env


def _kill_process_tree(proc: subprocess.Popen[str]) -> None:
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                shell=False,
            )
        else:
            proc.kill()
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def _tail(text: str, max_lines: int = 35) -> list[str]:
    lines = [line.rstrip() for line in text.splitlines() if line.strip()]
    return lines[-max_lines:]


def _run_process(
    cmd: list[str],
    cwd: Path,
    timeout_s: float,
    env: dict[str, str] | None = None,
) -> tuple[int, str, float, bool]:
    t0 = time.perf_counter()
    proc = subprocess.Popen(
        cmd,
        cwd=str(cwd),
        env=env or _build_env(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
    )
    timed_out = False
    try:
        stdout, stderr = proc.communicate(timeout=timeout_s)
        rc = proc.returncode if proc.returncode is not None else -1
    except subprocess.TimeoutExpired:
        timed_out = True
        _kill_process_tree(proc)
        try:
            stdout, stderr = proc.communicate(timeout=5)
        except Exception:
            stdout, stderr = "", ""
        rc = -1
    duration_s = time.perf_counter() - t0
    combined = (stdout or "") + ("\n" if stdout and stderr else "") + (stderr or "")
    return rc, combined, duration_s, timed_out


def _runner_to_group(runner: str) -> str:
    if runner == "guardrails":
        return "guardrails"
    if runner == "tsc":
        return "tsc"
    if runner == "pytest":
        return "pytest"
    if runner in ("node_test", "node_script"):
        return "node"
    if runner == "ts_test":
        return "ts"
    raise ValueError(f"Unknown runner in manifest: {runner}")


def _load_manifest() -> dict[str, Any]:
    if not MANIFEST_PATH.is_file():
        raise FileNotFoundError(f"Manifest not found: {MANIFEST_PATH.relative_to(REPO_ROOT).as_posix()}")
    return json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))


def _format_cmd_display(cmd: list[str]) -> str:
    parts: list[str] = []
    for p in cmd:
        try:
            rel = Path(p).resolve().relative_to(REPO_ROOT).as_posix()
            parts.append(rel if " " not in rel else f'"{rel}"')
        except Exception:
            if p == sys.executable:
                parts.append("python")
            else:
                parts.append(p if " " not in p else f'"{p}"')
    return " ".join(parts)


def _balanced_shards(suites: list[dict[str, Any]], shard_count: int) -> list[list[dict[str, Any]]]:
    n = max(1, min(shard_count, len(suites)))
    buckets: list[list[dict[str, Any]]] = [[] for _ in range(n)]
    totals = [0 for _ in range(n)]
    for entry in sorted(suites, key=lambda s: int(s.get("baseline_ms", 1000)), reverse=True):
        idx = min(range(n), key=lambda i: totals[i])
        buckets[idx].append(entry)
        totals[idx] += max(100, int(entry.get("baseline_ms", 1000)))
    return [b for b in buckets if b]


def _run_guardrails(entry: dict[str, Any]) -> SuiteResult:
    cmd = [sys.executable, "-B", str(REPO_ROOT / entry["path"]), "--docs-only"]
    rc, out, dur, timed_out = _run_process(cmd, REPO_ROOT, float(entry.get("timeout_s", 30)))
    return SuiteResult(
        group="guardrails",
        path=entry["path"],
        command_display=_format_cmd_display(cmd),
        passed=(rc == 0 and not timed_out),
        rc=rc,
        duration_s=dur,
        timed_out=timed_out,
        tail_lines=_tail(out),
    )


def _run_tsc(entry: dict[str, Any], node_bin: str) -> SuiteResult:
    cmd = [node_bin, str(TSC_BIN), "--noEmit", "--project", str(REPO_ROOT / entry["path"])]
    rc, out, dur, timed_out = _run_process(cmd, REPO_ROOT, float(entry.get("timeout_s", 60)))
    return SuiteResult(
        group="tsc",
        path=entry["path"],
        command_display="node frontend-mobile-preview/node_modules/typescript/bin/tsc --noEmit --project frontend-mobile-preview/tsconfig.json",
        passed=(rc == 0 and not timed_out),
        rc=rc,
        duration_s=dur,
        timed_out=timed_out,
        tail_lines=_tail(out),
    )


def _run_pytest_group(
    entries: list[dict[str, Any]],
    tier: str,
    shard_count: int,
) -> list[SuiteResult]:
    if not entries:
        return []

    parallel_entries = [e for e in entries if not e.get("serial")]
    serial_entries = [e for e in entries if e.get("serial")]

    def run_shard(label: str, shard: list[dict[str, Any]]) -> SuiteResult:
        rel_paths = [s["path"] for s in shard]
        timeout_s = float(max(int(s.get("timeout_s", 120)) for s in shard))
        cmd = [
            sys.executable,
            "-B",
            "-m",
            "pytest",
            "-p",
            "no:cacheprovider",
            "-q",
            "--tb=short",
            *rel_paths,
        ]
        rc, out, dur, timed_out = _run_process(cmd, REPO_ROOT, timeout_s)
        m = PYTEST_PASSED_RE.findall(out)
        passed_tests = int(m[-1]) if m else 0
        cmd_disp = (
            f"python -B -m pytest -p no:cacheprovider -q --tb=short {' '.join(rel_paths[:3])}"
            + (f" ... (+{len(rel_paths) - 3} more)" if len(rel_paths) > 3 else "")
        )
        return SuiteResult(
            group="pytest",
            path=label,
            command_display=cmd_disp,
            passed=(rc == 0 and not timed_out),
            rc=rc,
            duration_s=dur,
            timed_out=timed_out,
            tail_lines=_tail(out),
            meta={"suite_count": len(shard), "passed_tests": passed_tests, "paths": rel_paths},
        )

    results: list[SuiteResult] = []
    if parallel_entries:
        if len(parallel_entries) > 12 and tier == "gate_fast" and shard_count > 1:
            shards = _balanced_shards(parallel_entries, shard_count)
        else:
            shards = [parallel_entries]

        if len(shards) == 1:
            shard = shards[0]
            label = shard[0]["path"] if len(shard) == 1 else f"pytest ({len(shard)} suites)"
            results.append(run_shard(label, shard))
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=len(shards)) as ex:
                futs = [
                    ex.submit(run_shard, f"pytest shard {idx + 1}/{len(shards)} ({len(shard)} suites)", shard)
                    for idx, shard in enumerate(shards)
                ]
                for fut in futs:
                    results.append(fut.result())

    if serial_entries:
        # Run CPU/timing-sensitive suites sequentially after parallel shards finish.
        serial_label = (
            serial_entries[0]["path"]
            if len(serial_entries) == 1
            else f"pytest serial ({len(serial_entries)} suites)"
        )
        results.append(run_shard(serial_label, serial_entries))

    return results


def _run_node_group(entries: list[dict[str, Any]], node_bin: str, workers: int) -> list[SuiteResult]:
    if not entries:
        return []

    def run_one(entry: dict[str, Any]) -> SuiteResult:
        rel = entry["path"]
        abs_path = REPO_ROOT / rel
        if entry["runner"] == "node_test":
            cmd = [node_bin, "--test", str(abs_path)]
            disp = f"node --test {rel}"
        else:
            cmd = [node_bin, str(abs_path)]
            disp = f"node {rel}"
        rc, out, dur, timed_out = _run_process(cmd, REPO_ROOT, float(entry.get("timeout_s", 30)))
        return SuiteResult(
            group="node",
            path=rel,
            command_display=disp,
            passed=(rc == 0 and not timed_out),
            rc=rc,
            duration_s=dur,
            timed_out=timed_out,
            tail_lines=_tail(out),
        )

    results: list[SuiteResult] = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
        for res in ex.map(run_one, entries):
            results.append(res)
    return results


def _run_ts_group(entries: list[dict[str, Any]], node_bin: str, workers: int) -> list[SuiteResult]:
    if not entries:
        return []
    if not ESBUILD_MAIN.is_file():
        return [
            SuiteResult(
                group="ts",
                path=e["path"],
                command_display=f"esbuild + node {e['path']}",
                passed=False,
                rc=1,
                duration_s=0.0,
                tail_lines=["esbuild not found in frontend-mobile-preview/node_modules/esbuild"],
            )
            for e in entries
        ]

    results: list[SuiteResult] = []
    with tempfile.TemporaryDirectory(prefix="imagex_ts_gate_") as tmpdir:
        tmp_path = Path(tmpdir)

        def run_one(idx_entry: tuple[int, dict[str, Any]]) -> SuiteResult:
            idx, entry = idx_entry
            rel = entry["path"]
            src = REPO_ROOT / rel
            bundle = tmp_path / f"{idx}_{src.stem}.mjs"
            timeout_s = float(entry.get("timeout_s", 30))
            build_js = (
                "import('esbuild').then(async ({ build }) => {"
                f"await build({{ entryPoints: [{str(src)!r}], bundle: true, platform: 'node', format: 'esm', outfile: {str(bundle)!r} }});"
                "}).catch(err => { console.error(err); process.exit(1); });"
            )
            b_rc, b_out, b_dur, b_to = _run_process([node_bin, "-e", build_js], FRONTEND_DIR, timeout_s)
            if b_rc != 0 or b_to or not bundle.is_file():
                return SuiteResult(
                    group="ts",
                    path=rel,
                    command_display=f"esbuild bundle {rel}",
                    passed=False,
                    rc=b_rc,
                    duration_s=b_dur,
                    timed_out=b_to,
                    tail_lines=_tail(b_out),
                )
            remaining = max(5.0, timeout_s - b_dur)
            r_rc, r_out, r_dur, r_to = _run_process([node_bin, str(bundle)], FRONTEND_DIR, remaining)
            return SuiteResult(
                group="ts",
                path=rel,
                command_display=f"esbuild + node {rel}",
                passed=(r_rc == 0 and not r_to),
                rc=r_rc,
                duration_s=b_dur + r_dur,
                timed_out=r_to,
                tail_lines=_tail(r_out),
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
            for res in ex.map(run_one, list(enumerate(entries))):
                results.append(res)
    return results


def _print_list(manifest: dict[str, Any]) -> int:
    summary = manifest.get("summary", {})
    print("=== IMAGEX Regression Manifest Summary ===")
    print(f"Schema: v{manifest.get('schema_version')} | Generated: {manifest.get('generated_at')}")
    env = manifest.get("environment", {})
    print(f"Environment: {env.get('os')} | Python {env.get('python')} | Node {env.get('node')}")
    print(f"Total entries: {summary.get('total', len(manifest.get('suites', [])))}")
    by_tier = summary.get("by_tier", {})
    print(
        f"By tier: gate_fast={by_tier.get('gate_fast', 0)} | "
        f"live_or_e2e={by_tier.get('live_or_e2e', 0)} | "
        f"quarantined={by_tier.get('quarantined', 0)}"
    )
    print("\nBy runner:")
    print(f"  {'runner':<14} {'gate_fast':>10} {'live_or_e2e':>12} {'quarantined':>12}")
    print(f"  {'-' * 50}")
    for runner, counts in summary.get("by_runner", {}).items():
        print(
            f"  {runner:<14} {counts.get('gate_fast', 0):>10} "
            f"{counts.get('live_or_e2e', 0):>12} {counts.get('quarantined', 0):>12}"
        )
    quarantined = [s for s in manifest.get("suites", []) if s.get("tier") == "quarantined"]
    if quarantined:
        print(f"\nQuarantined ({len(quarantined)}):")
        for s in quarantined:
            print(f"  - [{s['runner']}] {s['path']}: {s.get('reason', '')}")
    return 0


def _run_self_test_fail(as_json: bool) -> int:
    cmd = [sys.executable, "-B", "-c", "import sys; print('synthetic failure probe', file=sys.stderr); sys.exit(1)"]
    rc, out, dur, timed_out = _run_process(cmd, REPO_ROOT, 10.0)
    res = SuiteResult(
        group="self_test",
        path="synthetic_failure_probe",
        command_display="python -B -c \"import sys; print('synthetic failure probe', file=sys.stderr); sys.exit(1)\"",
        passed=(rc == 0 and not timed_out),
        rc=rc,
        duration_s=dur,
        timed_out=timed_out,
        tail_lines=_tail(out),
    )
    exit_code = 0 if res.passed else 1
    if as_json:
        payload = {
            "mode": "self_test_fail",
            "overall": "FAIL" if exit_code != 0 else "PASS",
            "exit_code": exit_code,
            "result": {
                "group": res.group,
                "path": res.path,
                "command": res.command_display,
                "passed": res.passed,
                "rc": res.rc,
                "duration_s": round(res.duration_s, 3),
                "tail": res.tail_lines,
            },
        }
        print(json.dumps(payload, indent=2, ensure_ascii=False))
    else:
        print("=== IMAGEX Regression Gate — Self-Test Failure Probe ===")
        print(f"[FAIL] {res.path} (rc={res.rc}, {res.duration_s:.2f}s)")
        print(f"       Command: {res.command_display}")
        for line in res.tail_lines:
            print(f"       | {line}")
        print(f"=== OVERALL: {'FAIL' if exit_code != 0 else 'PASS'} (exit {exit_code}) ===")
    return exit_code


def _validate_paths_exist(suites: list[dict[str, Any]]) -> list[str]:
    missing: list[str] = []
    for s in suites:
        if not (REPO_ROOT / s["path"]).exists():
            missing.append(s["path"])
    return sorted(set(missing))


def _summarize_group(group: str, label: str, results: list[SuiteResult], wall_s: float) -> tuple[bool, str]:
    failed = [r for r in results if not r.passed]
    passed = [r for r in results if r.passed]
    ok = len(failed) == 0
    tag = "PASS" if ok else "FAIL"
    if group == "pytest":
        suite_total = sum(int(r.meta.get("suite_count", 1)) for r in results)
        suite_passed = sum(int(r.meta.get("suite_count", 1)) for r in passed)
        test_passed = sum(int(r.meta.get("passed_tests", 0)) for r in passed)
        extra = f" ({test_passed} tests)" if test_passed else ""
        return ok, f"[{tag}] {label} — {suite_passed}/{suite_total} suites{extra} passed ({wall_s:.2f}s)"
    return ok, f"[{tag}] {label} — {len(passed)}/{len(results)} passed ({wall_s:.2f}s)"


def main(argv: list[str] | None = None) -> int:
    _configure_stdio()
    parser = argparse.ArgumentParser(description="IMAGEX Unified Deterministic Regression Gate (Phase 2)")
    parser.add_argument("--tier", choices=("gate_fast", "live_or_e2e"), default="gate_fast")
    parser.add_argument("--include-quarantine", action="store_true", help="Also execute quarantined suites")
    parser.add_argument("--only", default=None, help="Comma-separated subset: guardrails,tsc,pytest,node,ts")
    parser.add_argument("--workers", type=int, default=6, help="Parallel workers for Node/TS suites (default: 6)")
    parser.add_argument("--list", action="store_true", help="Print manifest counts without running tests")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON report to stdout")
    parser.add_argument("--self-test-fail", action="store_true", help="Run synthetic failing probe (must exit 1)")
    args = parser.parse_args(argv)

    if args.self_test_fail:
        return _run_self_test_fail(args.as_json)

    manifest = _load_manifest()
    if args.list:
        return _print_list(manifest)

    if args.only:
        selected_groups = [g.strip().lower() for g in args.only.split(",") if g.strip()]
        bad = [g for g in selected_groups if g not in VALID_GROUPS]
        if bad:
            print(f"ERROR: Invalid --only group(s): {', '.join(bad)}. Valid: {', '.join(VALID_GROUPS)}", file=sys.stderr)
            return 1
    else:
        selected_groups = list(VALID_GROUPS)

    all_suites: list[dict[str, Any]] = manifest.get("suites", [])
    gate_fast_all = [s for s in all_suites if s.get("tier") == "gate_fast"]
    quarantined_all = [s for s in all_suites if s.get("tier") == "quarantined"]
    e2e_all = [s for s in all_suites if s.get("tier") == "live_or_e2e"]

    selected_tiers = {args.tier}
    if args.include_quarantine:
        selected_tiers.add("quarantined")

    selected_suites = [
        s
        for s in all_suites
        if s.get("tier") in selected_tiers and _runner_to_group(s["runner"]) in selected_groups
    ]

    # Preflight manifest path integrity (all gate_fast + selected entries)
    check_pool = gate_fast_all + selected_suites if args.tier == "gate_fast" else selected_suites
    missing = _validate_paths_exist(check_pool)
    if missing:
        if args.as_json:
            print(json.dumps({"overall": "FAIL", "exit_code": 1, "missing_paths": missing}, indent=2))
        else:
            print("ERROR: Manifest references missing file(s) on disk:", file=sys.stderr)
            for m in missing:
                print(f"  - {m}", file=sys.stderr)
        return 1

    node_bin = shutil.which("node")
    needs_node = any(_runner_to_group(s["runner"]) in ("tsc", "node", "ts") for s in selected_suites)
    if needs_node and not node_bin:
        print("ERROR: 'node' executable not found on PATH.", file=sys.stderr)
        return 1

    group_labels = {
        "guardrails": "Guardrails (--docs-only)",
        "tsc": "TypeScript (tsc --noEmit)",
        "pytest": f"Pytest ({args.tier})",
        "node": "Node .cjs suites",
        "ts": "TypeScript .test.ts suites",
    }

    t_total = time.perf_counter()
    group_outputs: list[dict[str, Any]] = []
    all_failures: list[SuiteResult] = []
    suite_units_passed = 0
    suite_units_failed = 0

    for group in selected_groups:
        entries = [s for s in selected_suites if _runner_to_group(s["runner"]) == group]
        if not entries:
            continue
        t_grp = time.perf_counter()
        if group == "guardrails":
            res_list = [_run_guardrails(e) for e in entries]
        elif group == "tsc":
            res_list = [_run_tsc(e, node_bin or "node") for e in entries]
        elif group == "pytest":
            shard_count = min(3, max(1, args.workers))
            res_list = _run_pytest_group(entries, args.tier, shard_count)
        elif group == "node":
            res_list = _run_node_group(entries, node_bin or "node", args.workers)
        else:
            res_list = _run_ts_group(entries, node_bin or "node", args.workers)
        wall_s = time.perf_counter() - t_grp

        ok, summary_line = _summarize_group(group, group_labels[group], res_list, wall_s)
        failures = [r for r in res_list if not r.passed]
        all_failures.extend(failures)
        if group == "pytest":
            suite_units_passed += sum(int(r.meta.get("suite_count", 1)) for r in res_list if r.passed)
            suite_units_failed += sum(int(r.meta.get("suite_count", 1)) for r in failures)
        else:
            suite_units_passed += sum(1 for r in res_list if r.passed)
            suite_units_failed += len(failures)

        group_outputs.append({
            "group": group,
            "label": group_labels[group],
            "passed": ok,
            "duration_s": round(wall_s, 3),
            "summary": summary_line,
            "results": [
                {
                    "path": r.path,
                    "command": r.command_display,
                    "passed": r.passed,
                    "rc": r.rc,
                    "timed_out": r.timed_out,
                    "duration_s": round(r.duration_s, 3),
                    "meta": r.meta,
                    "tail": r.tail_lines if not r.passed else [],
                }
                for r in res_list
            ],
        })

    total_wall_s = time.perf_counter() - t_total
    exit_code = 0 if not all_failures else 1
    quarantined_skipped = 0 if args.include_quarantine else len(quarantined_all)
    e2e_skipped = len(e2e_all) if args.tier == "gate_fast" else 0

    if args.as_json:
        payload = {
            "tier": args.tier,
            "include_quarantine": args.include_quarantine,
            "selected_groups": selected_groups,
            "overall": "PASS" if exit_code == 0 else "FAIL",
            "exit_code": exit_code,
            "duration_s": round(total_wall_s, 3),
            "counts": {
                "passed": suite_units_passed,
                "failed": suite_units_failed,
                "quarantined_skipped": quarantined_skipped,
                "e2e_skipped": e2e_skipped,
            },
            "groups": group_outputs,
        }
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return exit_code

    print(f"=== IMAGEX Unified Regression Gate (tier={args.tier}) ===")
    for g in group_outputs:
        print(g["summary"])
    if all_failures:
        print("\n--- FAILURES ---")
        for f in all_failures:
            reason = "TIMEOUT" if f.timed_out else f"rc={f.rc}"
            print(f"[FAIL] {f.path} ({reason}, {f.duration_s:.2f}s)")
            print(f"       Command: {f.command_display}")
            for line in f.tail_lines:
                print(f"       | {line}")
    print(
        f"\nPASSED={suite_units_passed} | FAILED={suite_units_failed} | "
        f"QUARANTINED={quarantined_skipped} | E2E_SKIPPED={e2e_skipped} | "
        f"TIME={total_wall_s:.2f}s"
    )
    print(f"=== OVERALL: {'PASS' if exit_code == 0 else 'FAIL'} (exit {exit_code}) ===")
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
