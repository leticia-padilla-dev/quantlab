"""Offline evidence regressions through the real historical Run pipeline."""

import hashlib
import json
import shutil
import sys
from pathlib import Path
from typing import Any, IO

import numpy as np
import pandas as pd
import pytest

from quantlab import app
from quantlab.backtest.engine import run_backtest
from quantlab.backtest.metrics import compute_metrics
from quantlab.cli import run as run_cli
from quantlab.features.indicators import add_indicators
from quantlab.reporting.run_report import build_report
from quantlab.runs.artifacts import canonical_run_artifact_names
from quantlab.runs.quantitative_provenance import (
    AUTHORITY_CURRENT,
    resolve_quantitative_authority,
)
from quantlab.strategies.rsi_ma_atr import RsiMaAtrStrategy


FILES = {
    "historical_ohlcv": "historical_ohlcv.csv",
    "historical_timeseries": "historical_timeseries.csv",
    "historical_evidence_manifest": "historical_evidence_manifest.json",
}


def _provider_frame(open_position: bool) -> pd.DataFrame:
    if open_position:
        cycle = [100, 103, 106, 109, 110, 109, 106, 103, 100, 97,
                 94, 91, 90, 91, 94, 97, 99, 100, 101, 103]
        close = np.resize(cycle, 145).astype(float)
    else:
        close = np.arange(100.0, 245.0)
    frame = pd.DataFrame(
        {
            "Open": close - 0.2,
            "High": close + 0.5,
            "Low": close - 0.5,
            "Close": close,
            "Volume": np.arange(len(close)) + 1000,
        },
        index=pd.date_range(
            "2023-01-01", periods=len(close), freq="D",
            tz="UTC" if open_position else None, name="Date",
        ),
    )
    frame.iloc[8, 0] = np.nan  # removed by the existing source normalizer
    return frame


def _run_request(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, provider_frame: pd.DataFrame,
    *, expected_exit: int = 0,
) -> tuple[list[dict], list[dict]]:
    downloads = []

    def download(ticker: str, **kwargs: Any) -> pd.DataFrame:
        downloads.append({"ticker": ticker, **kwargs})
        return provider_frame.copy()

    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr("quantlab.data.sources.yf.download", download)
    monkeypatch.setattr(app, "handle_run_command", run_cli.handle_run_command)
    monkeypatch.setenv("QUANTLAB_SOURCE_GIT_COMMIT", "a" * 40)
    signal_file = tmp_path / "signals.jsonl"
    monkeypatch.setattr(sys, "argv", [
        "main.py", "--json-request", json.dumps({
            "schema_version": "1.0", "request_id": "req_historical_evidence",
            "command": "run", "params": {
                "ticker": "ETH-USD", "start": "2023-01-01", "end": "2024-01-01",
                "interval": "1d", "paper": False,
            },
        }), "--signal-file", str(signal_file),
    ])
    with pytest.raises(SystemExit) as exc:
        app.main()
    assert exc.value.code == expected_exit
    events = [json.loads(line) for line in signal_file.read_text(encoding="utf-8").splitlines()]
    assert len(downloads) == 1
    return events, downloads


def _assert_csv_matches(path: Path, frame: pd.DataFrame) -> None:
    saved = pd.read_csv(path, float_precision="round_trip")
    assert saved.pop("timestamp").tolist() == [ts.isoformat() for ts in frame.index]
    pd.testing.assert_frame_equal(
        saved, frame.reset_index(drop=True), check_dtype=False, check_exact=True
    )


def _hashes_match(run_dir: Path, manifest: dict) -> bool:
    return all(
        hashlib.sha256((run_dir / file["file_name"]).read_bytes()).hexdigest() == file["sha256"]
        for file in (manifest["observed"], manifest["effective"])
    )


@pytest.mark.parametrize("open_position", [True, False], ids=["open-terminal", "zero-trades"])
def test_historical_request_persists_exact_evidence(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, open_position: bool,
) -> None:
    source = _provider_frame(open_position)
    normalized = source.rename(columns=str.lower).dropna()
    enriched = add_indicators(normalized)
    expected = run_backtest(enriched, RsiMaAtrStrategy().generate_signals(enriched))
    expected_metrics = compute_metrics(expected, interval="1d")

    events, downloads = _run_request(monkeypatch, tmp_path, source)
    assert downloads[0]["auto_adjust"] is True
    completed = events[-1]
    assert completed["event"] == "SESSION_COMPLETED"
    run_dir = Path(completed["artifacts_path"])
    report = json.loads((run_dir / "report.json").read_text(encoding="utf-8"))
    metadata = json.loads((run_dir / "metadata.json").read_text(encoding="utf-8"))
    config = json.loads((run_dir / "config.json").read_text(encoding="utf-8"))
    metrics = json.loads((run_dir / "metrics.json").read_text(encoding="utf-8"))
    manifest = json.loads((run_dir / FILES["historical_evidence_manifest"]).read_text(encoding="utf-8"))
    contract = report["machine_contract"]
    assert contract["artifacts"] == {**canonical_run_artifact_names(), **FILES}
    assert set(FILES.values()) <= {a["file_name"] for a in report["artifacts"]}
    assert manifest["schema_version"] == "1.0"
    assert manifest["run_id"] == completed["run_id"]
    assert manifest["ticker"] == config["ticker"] == "ETH-USD"
    assert manifest["interval"] == "1d"
    assert manifest["data_source"] == {"name": "yfinance", "auto_adjust": True}
    assert manifest["requested"] == {"start": "2023-01-01", "end": "2024-01-01"}
    assert manifest["excluded_rows"] == 99
    for kind, file_key, frame in (
        ("observed", "historical_ohlcv", normalized),
        ("effective", "historical_timeseries", expected),
    ):
        record = manifest[kind]
        assert record["file_name"] == FILES[file_key]
        assert record["rows"] == len(frame)
        assert record["timestamp_min"] == frame.index.min().isoformat()
        assert record["timestamp_max"] == frame.index.max().isoformat()
        assert record["timezone"] == ("UTC" if open_position else None)
        assert record["index_name"] == "Date"
        _assert_csv_matches(run_dir / record["file_name"], frame)
    assert manifest["observed"]["rows"] == 144
    assert manifest["effective"]["rows"] == 45
    assert expected.position.iloc[-1] == int(open_position)
    assert expected.trade[expected.trade != 0].tolist() == (
        [1, -1, 1, -1, 1, -1, 1, -1, 1] if open_position else []
    )
    if not open_position:
        assert (expected[["fees", "slip_cost", "strategy_ret_net"]] == 0).all().all()
        assert (expected.equity == 1).all()

    assert metadata["config_hash"] == "a33748977080f7a4ad5d3b2fb86bbac621160bbe"
    expected_summary = {
        "total_return": expected_metrics["total_return"],
        "sharpe_simple": expected_metrics["sharpe_simple"],
        "max_drawdown": expected_metrics["max_drawdown"],
        "trades": expected_metrics["trades"],
        "win_rate": expected_metrics["winrate_active_days"],
    }
    assert report["summary"] == contract["summary"] == metrics["summary"] == expected_summary
    # Reference results from the unchanged engine/config at the 4a0fd61 base.
    baseline_summary = {
        "total_return": -0.037753471195450805,
        "sharpe_simple": -0.7749293254380597,
        "max_drawdown": -0.1539574849842883,
        "trades": 9,
        "win_rate": 0.5238095238095238,
    } if open_position else dict.fromkeys(expected_summary, 0)
    assert report["summary"] == pytest.approx(baseline_summary)
    for key in ("quantitative_contract", "artifact_identity", "canonical_metric_payload"):
        assert metadata[key] == metrics[key] == report[key] == contract[key]
    assert metadata["quantitative_contract"] == {
        "artifact_type": "run",
        "version": "1.0",
        "policies": {
            "annualization": {
                "version": "interval_timestamp_validated_v1",
                "applicability": "applied",
                "reason": None,
            },
            "fee_and_slippage": {
                "version": "notional_adverse_price_v1", "applicability": "applied",
            },
            "forward_resume_accounting": {
                "version": "exactly_once_v1", "applicability": "not_applicable",
            },
            "oos_equity_stitching": {
                "version": "continuous_compounding_v1", "applicability": "not_applicable",
            },
        },
    }
    assert "bound_quantitative_inputs" not in metadata["canonical_metric_payload"]
    assert resolve_quantitative_authority(run_dir).authority_status == AUTHORITY_CURRENT

    assert _hashes_match(run_dir, manifest)
    tampered = tmp_path / "tampered_copy"
    shutil.copytree(run_dir, tampered)
    with (tampered / FILES["historical_timeseries"]).open("ab") as stream:
        stream.write(b"\n")
    assert not _hashes_match(tampered, manifest)
    assert _hashes_match(run_dir, manifest)


@pytest.mark.parametrize("failed_file", list(FILES.values()))
def test_evidence_write_failure_fails_request(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, failed_file: str,
) -> None:
    original_open = Path.open

    def fail_write(path: Path, mode: str = "r", *args: Any, **kwargs: Any) -> IO[Any]:
        if path.name == failed_file and mode == "x":
            raise OSError("fixture disk write failed")
        return original_open(path, mode, *args, **kwargs)

    monkeypatch.setattr(Path, "open", fail_write)
    events, _ = _run_request(monkeypatch, tmp_path, _provider_frame(True), expected_exit=1)
    assert events[-1]["event"] == "SESSION_FAILED"
    assert "fixture disk write failed" in events[-1]["message"]
    run_dir, = (tmp_path / "outputs" / "runs").iterdir()
    assert not (run_dir / "metadata.json").exists()
    assert not (run_dir / "report.json").exists()
    assert not (run_dir / FILES["historical_evidence_manifest"]).exists()


def test_existing_historical_directory_is_never_overwritten(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
) -> None:
    existing = tmp_path / "outputs" / "runs" / "legacy_run"
    existing.mkdir(parents=True)
    (existing / "metadata.json").write_text(
        json.dumps({"run_id": "legacy_run", "mode": "run", "command": "run", "status": "success"}),
        encoding="utf-8",
    )
    (existing / "report.json").write_text("{}", encoding="utf-8")
    before = {path.name: path.read_bytes() for path in existing.iterdir()}
    # Older runs still build reports with the original canonical machine links.
    assert build_report(str(existing))["machine_contract"]["artifacts"] == canonical_run_artifact_names()
    monkeypatch.setattr(run_cli, "generate_run_id", lambda *args: existing.name)
    events, _ = _run_request(monkeypatch, tmp_path, _provider_frame(True), expected_exit=1)
    assert events[-1]["event"] == "SESSION_FAILED"
    assert events[-1]["error_type"] == "FileExistsError"
    assert {path.name: path.read_bytes() for path in existing.iterdir()} == before
