"""Persist the input and simulated rows of a single historical backtest."""

import hashlib
from pathlib import Path
from typing import Any

import pandas as pd

from quantlab.runs.serializers import to_json


HISTORICAL_EVIDENCE_ARTIFACTS = {
    "historical_ohlcv": "historical_ohlcv.csv",
    "historical_timeseries": "historical_timeseries.csv",
    "historical_evidence_manifest": "historical_evidence_manifest.json",
}


def _write_frame(frame: pd.DataFrame, path: Path) -> dict[str, Any]:
    index = frame.index
    # Preserve order, precision and the original offset of each bar timestamp.
    exported = frame.copy(deep=False)
    exported.index = pd.Index([timestamp.isoformat() for timestamp in index])
    with path.open("x", encoding="utf-8", newline="") as stream:
        exported.to_csv(stream, index_label="timestamp", lineterminator="\n")

    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)

    return {
        "file_name": path.name,
        "sha256": digest.hexdigest(),
        "rows": len(frame),
        "timestamp_min": index.min().isoformat(),
        "timestamp_max": index.max().isoformat(),
        "index_name": index.name,
        "timezone": str(index.tz) if index.tz is not None else None,
    }


def write_historical_evidence(
    run_dir: Path,
    *,
    config: dict[str, Any],
    ohlcv: pd.DataFrame,
    timeseries: pd.DataFrame,
) -> None:
    """Write both original frames and publish their byte hashes in a final manifest.

    The caller must own a new run directory. Exclusive writes reject collisions,
    and any write or hashing error propagates before successful run publication.
    """
    observed = _write_frame(
        ohlcv, run_dir / HISTORICAL_EVIDENCE_ARTIFACTS["historical_ohlcv"]
    )
    effective = _write_frame(
        timeseries, run_dir / HISTORICAL_EVIDENCE_ARTIFACTS["historical_timeseries"]
    )
    manifest = {
        "schema_version": "1.0",
        "run_id": run_dir.name,
        "ticker": config["ticker"],
        "interval": config["interval"],
        "data_source": {"name": "yfinance", "auto_adjust": True},
        "requested": {"start": config["start"], "end": config["end"]},
        "observed": observed,
        "effective": effective,
        "excluded_rows": len(ohlcv) - len(timeseries),
    }
    manifest_path = run_dir / HISTORICAL_EVIDENCE_ARTIFACTS["historical_evidence_manifest"]
    with manifest_path.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(to_json(manifest) + "\n")
