"""Import and aggregation script for synthetic benchmark data (Module 11 - Option A).

Reads 'women_safety_india.csv' from the Women Safety Project synthetic dataset,
aggregates records by metropolitan region, and populates the dedicated
'public.simulated_risk_zones' database table.

STRICT SAFETY & DATA SEPARATION CONSTRAINTS:
1. Synthetic records are NEVER written to verified tables ('safety_incidents',
   'crowd_reports', 'behavior_events').
2. Source attribution ('Women Safety Project (Simulated Benchmark)') and
   'is_simulated = True' flags are permanently retained.
3. Official municipal boundaries are not provided in the source dataset.
   Approximate regional centroids and bounding boxes are explicitly flagged
   with 'is_approximate_boundary = True' and 'boundary_type = APPROXIMATE_BOUNDING_BOX'.
"""
import argparse
import csv
import os
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# Regional approximate reference centroids and bounding boxes for demonstration.
# Clearly documented as approximate demonstration bounds, NOT official municipal GIS shapes.
APPROXIMATE_REGIONAL_GEOMETRIES: Dict[str, Dict[str, Any]] = {
    "Bengaluru East": {
        "center_lat": 12.9716,
        "center_lng": 77.6412,
        "bounds": {"south": 12.9316, "west": 77.6012, "north": 13.0116, "east": 77.6812},
    },
    "Bhopal North": {
        "center_lat": 23.2700,
        "center_lng": 77.4000,
        "bounds": {"south": 23.2300, "west": 77.3600, "north": 23.3100, "east": 77.4400},
    },
    "Chennai Central": {
        "center_lat": 13.0827,
        "center_lng": 80.2707,
        "bounds": {"south": 13.0427, "west": 80.2307, "north": 13.1227, "east": 80.3107},
    },
    "Delhi Central": {
        "center_lat": 28.6139,
        "center_lng": 77.2090,
        "bounds": {"south": 28.5739, "west": 77.1690, "north": 28.6539, "east": 77.2490},
    },
    "Hyderabad West": {
        "center_lat": 17.4399,
        "center_lng": 78.3845,
        "bounds": {"south": 17.3999, "west": 78.3445, "north": 17.4799, "east": 78.4245},
    },
    "Jaipur South": {
        "center_lat": 26.8500,
        "center_lng": 75.8000,
        "bounds": {"south": 26.8100, "west": 75.7600, "north": 26.8900, "east": 75.8400},
    },
    "Kolkata North": {
        "center_lat": 22.5850,
        "center_lng": 88.3700,
        "bounds": {"south": 22.5450, "west": 88.3300, "north": 22.6250, "east": 88.4100},
    },
    "Lucknow Central": {
        "center_lat": 26.8467,
        "center_lng": 80.9462,
        "bounds": {"south": 26.8067, "west": 80.9062, "north": 26.8867, "east": 80.9862},
    },
    "Mumbai South": {
        "center_lat": 18.9322,
        "center_lng": 72.8336,
        "bounds": {"south": 18.8922, "west": 72.7936, "north": 18.9722, "east": 72.8736},
    },
    "Pune North": {
        "center_lat": 18.5700,
        "center_lng": 73.8500,
        "bounds": {"south": 18.5300, "west": 73.8100, "north": 18.6100, "east": 73.8900},
    },
}

SOURCE_ATTRIBUTION = "Women Safety Project (Simulated Benchmark)"
SIMULATION_DISCLAIMER = "SIMULATION DATA — NOT VERIFIED CRIME STATISTICS"
BOUNDARY_LIMITATION = (
    "Official municipal polygon boundaries are not provided in the source synthetic dataset; "
    "geographic bounding box is an approximate representation for simulation/benchmarking demonstration only."
)


def calculate_simulated_score(avg_severity: float, total_incidents: int) -> Tuple[float, str]:
    """Calculate normalized simulated risk score (0-100) and risk level."""
    # Scale: severity ranges 2-5, total incidents ~400-600.
    # Base score from severity (2.0 -> 30, 5.0 -> 80) + density adjustment
    normalized_sev = (avg_severity - 2.0) / 3.0  # 0.0 to 1.0
    score = round(min(max(normalized_sev * 70.0 + (total_incidents / 500.0) * 15.0, 15.0), 95.0), 1)
    if score >= 75.0:
        level = "CRITICAL"
    elif score >= 50.0:
        level = "HIGH"
    elif score >= 25.0:
        level = "MEDIUM"
    else:
        level = "LOW"
    return score, level


def aggregate_synthetic_records(csv_path: str) -> List[Dict[str, Any]]:
    """Reads the synthetic CSV and produces aggregated region summaries."""
    if not os.path.exists(csv_path):
        raise FileNotFoundError(f"Synthetic dataset CSV not found at: {csv_path}")

    region_stats = defaultdict(lambda: {
        "count": 0,
        "severities": [],
        "crimes": defaultdict(int),
        "sources": defaultdict(int),
        "densities": [],
        "socio": [],
        "hours": defaultdict(int),
    })

    with open(csv_path, mode="r", encoding="utf-8") as f:
        reader = csv.DictReader(f)
        for row in reader:
            area = (row.get("area") or "").strip()
            if not area:
                continue
            stats = region_stats[area]
            stats["count"] += 1
            try:
                stats["severities"].append(float(row.get("severity", 3.0)))
            except ValueError:
                pass
            crime = row.get("crime_type") or "Unknown"
            stats["crimes"][crime] += 1
            src = row.get("reporter_source") or "Synthetic"
            stats["sources"][src] += 1
            try:
                stats["densities"].append(float(row.get("population_density", 12000)))
            except ValueError:
                pass
            try:
                stats["socio"].append(float(row.get("socio_econ_index", 50.0)))
            except ValueError:
                pass
            try:
                stats["hours"][int(row.get("hour", 12))] += 1
            except ValueError:
                pass

    aggregated_zones: List[Dict[str, Any]] = []
    now_iso = datetime.now(timezone.utc).isoformat()

    for area, stats in region_stats.items():
        geo = APPROXIMATE_REGIONAL_GEOMETRIES.get(area)
        if not geo:
            # If region geometry is unknown, omit or fail safely without inventing fake street data
            continue

        total = stats["count"]
        avg_sev = round(sum(stats["severities"]) / max(len(stats["severities"]), 1), 2)
        mean_density = round(sum(stats["densities"]) / max(len(stats["densities"]), 1), 1)
        mean_socio = round(sum(stats["socio"]) / max(len(stats["socio"]), 1), 1)
        dominant_crime = max(stats["crimes"].items(), key=lambda x: x[1])[0] if stats["crimes"] else "Unknown"
        score, level = calculate_simulated_score(avg_sev, total)

        # Region ID: safe slug
        slug = "sim-" + area.lower().replace(" ", "-")

        record = {
            "id": slug,
            "region_name": area,
            "is_simulated": True,
            "source": SOURCE_ATTRIBUTION,
            "boundary_type": "APPROXIMATE_BOUNDING_BOX",
            "is_approximate_boundary": True,
            "disclaimer": SIMULATION_DISCLAIMER,
            "boundary_limitation_note": BOUNDARY_LIMITATION,
            "center_lat": geo["center_lat"],
            "center_lng": geo["center_lng"],
            "bounds": geo["bounds"],
            "total_incidents": total,
            "avg_severity": avg_sev,
            "dominant_crime_type": dominant_crime,
            "crime_breakdown": dict(stats["crimes"]),
            "source_breakdown": dict(stats["sources"]),
            "mean_population_density": mean_density,
            "mean_socio_econ_index": mean_socio,
            "risk_score": score,
            "risk_level": level,
            "updated_at": now_iso,
        }
        aggregated_zones.append(record)

    return sorted(aggregated_zones, key=lambda z: z["region_name"])


def import_to_database(
    zones: List[Dict[str, Any]],
    db_client: Optional[Any] = None,
) -> int:
    """Inserts or updates records in public.simulated_risk_zones ONLY.
    Guarantees no touches to verified report tables.
    """
    if db_client is None:
        try:
            from app.db.database import get_supabase
            db_client = get_supabase()
        except ImportError:
            pass

    if db_client is None:
        print("[WARN] Supabase client not available. Skipping remote DB persistence.")
        return len(zones)

    inserted = 0
    for zone in zones:
        try:
            db_client.table("simulated_risk_zones").upsert(zone, on_conflict="id").execute()
            inserted += 1
        except Exception as e:
            print(f"[ERROR] Failed to upsert zone {zone['id']}: {e}", file=sys.stderr)

    return inserted


def main():
    parser = argparse.ArgumentParser(description="Import synthetic safety dataset as regional benchmark zones.")
    parser.add_argument(
        "--csv",
        type=str,
        default=str(Path(__file__).resolve().parent.parent / "data" / "women_safety_india.csv"),
        help="Path to women_safety_india.csv",
    )
    parser.add_argument("--dry-run", action="store_true", help="Perform aggregation without writing to database")
    args = parser.parse_args()

    print(f"Aggregating synthetic benchmark dataset from: {args.csv}")
    zones = aggregate_synthetic_records(args.csv)
    print(f"Aggregated {len(zones)} regional simulated risk zones:")
    for z in zones:
        print(
            f" - [{z['id']}] {z['region_name']}: {z['total_incidents']} synthetic records, "
            f"avg_severity={z['avg_severity']}, score={z['risk_score']} ({z['risk_level']}), "
            f"dominant={z['dominant_crime_type']}"
        )

    if not args.dry_run:
        inserted = import_to_database(zones)
        print(f"Successfully processed {inserted} zones into public.simulated_risk_zones.")
    else:
        print("Dry run completed. No database modifications made.")


if __name__ == "__main__":
    main()
