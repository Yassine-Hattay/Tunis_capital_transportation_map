#!/usr/bin/env python3
"""Read-only inventory and GeoJSON audit for the Atlas web project.

Run from the project web directory:
    py audit_atlas_windows.py
Or specify a project root:
    py audit_atlas_windows.py "C:\\path\\to\\Android\\web"

Only creates reports/round2-audit and report files inside it. It does not
modify source data, PMTiles archives, JavaScript, or Android project files.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import re
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Iterable

SKIP_DIRS = {"node_modules", ".git", ".gradle", "build", "dist", "reports"}
DATA_SUFFIXES = {".pmtiles", ".mbtiles", ".pbf", ".osm", ".geojson", ".json", ".csv"}
CODE_SUFFIXES = {".js", ".html", ".ts"}


def human_size(n: int) -> str:
    value = float(n)
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if value < 1024 or unit == "TB":
            return f"{value:.1f} {unit}"
        value /= 1024
    return f"{n} B"


def iter_files(root: Path) -> Iterable[Path]:
    for base, dirs, files in os.walk(root):
        dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
        for name in files:
            yield Path(base) / name


def is_number(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def walk_positions(coords: Any) -> Iterable[tuple[float, float]]:
    """Yield GeoJSON-style [x,y,...] positions from nested coordinate arrays."""
    if not isinstance(coords, list):
        return
    if len(coords) >= 2 and is_number(coords[0]) and is_number(coords[1]):
        yield (float(coords[0]), float(coords[1]))
        return
    for child in coords:
        yield from walk_positions(child)


def inspect_geometry(geometry: Any, geom_counts: Counter[str], bounds: list[float] | None) -> int:
    if not isinstance(geometry, dict):
        return 0
    gtype = str(geometry.get("type", "Unknown"))
    geom_counts[gtype] += 1
    if gtype == "GeometryCollection":
        return sum(inspect_geometry(g, geom_counts, bounds) for g in geometry.get("geometries", []) or [])
    positions = list(walk_positions(geometry.get("coordinates")))
    if bounds is not None:
        for x, y in positions:
            if bounds[0] > x: bounds[0] = x
            if bounds[1] > y: bounds[1] = y
            if bounds[2] < x: bounds[2] = x
            if bounds[3] < y: bounds[3] = y
    return len(positions)


def collect_geojson_stats(obj: Any) -> dict[str, Any]:
    geom_counts: Counter[str] = Counter()
    feature_count = 0
    vertex_count = 0
    bounds = [float("inf"), float("inf"), float("-inf"), float("-inf")]

    def visit(node: Any) -> None:
        nonlocal feature_count, vertex_count
        if isinstance(node, dict):
            ntype = node.get("type")
            if ntype == "FeatureCollection":
                features = node.get("features") or []
                if isinstance(features, list):
                    for feature in features:
                        visit(feature)
                return
            if ntype == "Feature":
                feature_count += 1
                vertex_count += inspect_geometry(node.get("geometry"), geom_counts, bounds)
                return
            if ntype in {"Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon", "GeometryCollection"}:
                vertex_count += inspect_geometry(node, geom_counts, bounds)
                return
            # Some exports wrap their FeatureCollection under a named key.
            for value in node.values():
                if isinstance(value, (dict, list)):
                    visit(value)
        elif isinstance(node, list):
            for value in node:
                if isinstance(value, (dict, list)):
                    visit(value)

    visit(obj)
    if bounds[0] == float("inf"):
        bbox: str = ""
    else:
        bbox = ",".join(f"{v:.6f}" for v in bounds)
    return {
        "feature_count": feature_count,
        "vertex_count": vertex_count,
        "geometry_types": "; ".join(f"{k}:{v}" for k, v in sorted(geom_counts.items())),
        "bbox_lonlat": bbox,
    }


def top_level_description(obj: Any) -> tuple[str, str]:
    if isinstance(obj, dict):
        typ = str(obj.get("type", "object"))
        keys = ", ".join(str(k) for k in list(obj.keys())[:18])
        return typ, keys
    if isinstance(obj, list):
        sample = type(obj[0]).__name__ if obj else "empty"
        return "array", f"length={len(obj)}; first_item={sample}"
    return type(obj).__name__, ""


def write_csv(path: Path, rows: list[dict[str, Any]], fields: list[str]) -> None:
    with path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=fields, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def main() -> int:
    parser = argparse.ArgumentParser(description="Audit Atlas data files without modifying them")
    parser.add_argument("root", nargs="?", default=".", help="Atlas Android/web project directory (defaults to current directory)")
    args = parser.parse_args()

    root = Path(args.root).expanduser().resolve()
    if not root.is_dir():
        print(f"ERROR: project directory does not exist: {root}", file=sys.stderr)
        return 2
    if not (root / "index.html").is_file() or not (root / "data").is_dir():
        print("WARNING: this does not look like the expected Atlas web root (index.html and data\\ were not both found).", file=sys.stderr)

    out = root / "reports" / "round2-audit"
    out.mkdir(parents=True, exist_ok=True)
    files = list(iter_files(root))

    # Full relevant data inventory.
    inventory_rows = []
    for p in files:
        if p.suffix.lower() in DATA_SUFFIXES:
            try:
                size = p.stat().st_size
            except OSError:
                continue
            inventory_rows.append((size, p))
    inventory_rows.sort(reverse=True, key=lambda x: x[0])

    inv_path = out / "inventory.txt"
    with inv_path.open("w", encoding="utf-8") as f:
        f.write("ATLAS DATA INVENTORY (read-only audit)\n")
        f.write(f"Project root: {root}\n")
        f.write(f"Files scanned: {len(files)}\n\n")
        f.write("LARGEST DATA FILES FIRST\n")
        for size, p in inventory_rows:
            f.write(f"{size:>14,} bytes  {human_size(size):>10}  {p.relative_to(root)}\n")
        f.write("\nTRANSIT FOLDERS\n")
        for folder in ["data/bus_data", "data/light_metro_data", "data/RFR_data", "data/TGM_data", "data/pmtiles"]:
            d = root / Path(folder)
            f.write(f"\n[{folder}]\n")
            if not d.exists():
                f.write("  NOT FOUND\n")
                continue
            entries = sorted((x for x in d.iterdir() if x.is_file()), key=lambda x: x.name.lower())
            for p in entries:
                f.write(f"  {p.stat().st_size:>12,} bytes  {p.name}\n")

    # GeoJSON audit.
    geo_rows: list[dict[str, Any]] = []
    json_rows: list[dict[str, Any]] = []
    parse_errors: list[str] = []
    data_dir = root / "data"
    json_files = sorted((p for p in data_dir.rglob("*") if p.is_file() and p.suffix.lower() in {".json", ".geojson"}), key=lambda p: str(p).lower()) if data_dir.exists() else []

    for p in json_files:
        rel = str(p.relative_to(root))
        size = p.stat().st_size
        try:
            with p.open("r", encoding="utf-8-sig") as f:
                obj = json.load(f)
        except Exception as exc:
            parse_errors.append(f"{rel}: {type(exc).__name__}: {exc}")
            continue
        typ, keys = top_level_description(obj)
        stats = collect_geojson_stats(obj)
        row = {
            "file": rel,
            "bytes": size,
            "size_human": human_size(size),
            "top_level_type": typ,
            "top_level_keys_or_shape": keys,
            **stats,
        }
        json_rows.append(row)
        if p.suffix.lower() == ".geojson" or stats["feature_count"] or stats["vertex_count"]:
            geo_rows.append(row)

    fields = ["file", "bytes", "size_human", "top_level_type", "top_level_keys_or_shape", "feature_count", "vertex_count", "geometry_types", "bbox_lonlat"]
    write_csv(out / "json-summary.csv", json_rows, fields)
    write_csv(out / "geojson-summary.csv", geo_rows, fields)

    # CSV inspection: row counts and headers, no contents dumped.
    csv_rows: list[dict[str, Any]] = []
    for p in sorted((p for p in data_dir.rglob("*.csv") if p.is_file()), key=lambda p: str(p).lower()) if data_dir.exists() else []:
        try:
            with p.open("r", encoding="utf-8-sig", newline="") as f:
                reader = csv.reader(f)
                header = next(reader, [])
                row_count = sum(1 for _ in reader)
            csv_rows.append({"file": str(p.relative_to(root)), "bytes": p.stat().st_size, "data_rows": row_count, "columns": " | ".join(header)})
        except Exception as exc:
            csv_rows.append({"file": str(p.relative_to(root)), "bytes": p.stat().st_size, "data_rows": "ERROR", "columns": f"{type(exc).__name__}: {exc}"})
    write_csv(out / "csv-summary.csv", csv_rows, ["file", "bytes", "data_rows", "columns"])

    # PMTiles CLI information (optional).
    pmtiles_path = shutil.which("pmtiles")
    pmtiles_report = out / "pmtiles-info.txt"
    with pmtiles_report.open("w", encoding="utf-8") as f:
        archive = root / "data" / "pmtiles" / "tunis.pmtiles"
        f.write(f"Expected archive: {archive}\n")
        if archive.exists():
            f.write(f"Archive size: {archive.stat().st_size:,} bytes ({human_size(archive.stat().st_size)})\n")
        else:
            f.write("Archive not found at expected path.\n")
        f.write(f"PMTiles CLI: {pmtiles_path or 'NOT FOUND on PATH'}\n")
        if pmtiles_path and archive.exists():
            try:
                result = subprocess.run([pmtiles_path, "show", str(archive)], capture_output=True, text=True, timeout=60)
                f.write("\n--- pmtiles show ---\n")
                f.write(result.stdout or "")
                if result.stderr:
                    f.write("\n--- stderr ---\n" + result.stderr)
                f.write(f"\nExit code: {result.returncode}\n")
            except Exception as exc:
                f.write(f"Could not run pmtiles show: {type(exc).__name__}: {exc}\n")

    # Relevant runtime source references to understand how transit files are loaded/drawn.
    patterns = re.compile(r"geojson|route|transit|bus_data|light_metro|RFR_data|TGM_data|tunis\.pmtiles|PMTiles", re.I)
    code_matches: list[str] = []
    code_files = [p for p in files if p.suffix.lower() in CODE_SUFFIXES and p.stat().st_size < 8 * 1024 * 1024]
    for p in code_files:
        try:
            with p.open("r", encoding="utf-8-sig", errors="replace") as f:
                for line_no, line in enumerate(f, 1):
                    if patterns.search(line):
                        code_matches.append(f"{p.relative_to(root)}:{line_no}: {line.rstrip()[:260]}")
                        if len(code_matches) >= 350:
                            break
        except OSError:
            pass
        if len(code_matches) >= 350:
            break
    with (out / "code-references.txt").open("w", encoding="utf-8") as f:
        f.write("Runtime code lines referring to map/transit data (first 350 matches)\n\n")
        f.write("\n".join(code_matches) if code_matches else "No matches found.")

    # Short README-style console summary.
    print("\nATLAS AUDIT FINISHED")
    print(f"Project: {root}")
    print(f"Relevant data files: {len(inventory_rows)}")
    print(f"JSON / GeoJSON files parsed: {len(json_rows)}")
    print(f"GeoJSON-like files summarized: {len(geo_rows)}")
    print(f"CSV files summarized: {len(csv_rows)}")
    print(f"PMTiles CLI: {pmtiles_path or 'NOT FOUND (archive size still recorded)'}")
    if parse_errors:
        print(f"JSON parse errors: {len(parse_errors)} (see parse-errors.txt)")
        (out / "parse-errors.txt").write_text("\n".join(parse_errors), encoding="utf-8")
    print("\nReports written to:")
    for name in ["inventory.txt", "geojson-summary.csv", "json-summary.csv", "csv-summary.csv", "pmtiles-info.txt", "code-references.txt"]:
        print(f"  {out / name}")
    print("\nNo existing app files or map data were changed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
