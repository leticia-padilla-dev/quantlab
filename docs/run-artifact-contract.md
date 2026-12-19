# Run Artifact Contract

This document defines the public artifact contract for QuantLab run-producing workflows.

It is intended for:

- local CLI users
- machine-to-machine integrations
- external-consumer adapter work
- downstream tools that read run history from disk

## Contract Root

Canonical run artifacts live under:

```text
outputs/runs/<run_id>/
```

The shared run history index lives under:

```text
outputs/runs/
```

Paper-session artifacts live under:

```text
outputs/paper_sessions/<session_id>/
```

## Canonical Run Directory

The canonical artifact set for a run directory is:

```text
outputs/runs/<run_id>/
  metadata.json
  config.json
  metrics.json
  report.json
```

Additional artifacts may also exist, for example:

```text
outputs/runs/<run_id>/
  run_report.md
  trades.csv
  artifacts/
  leaderboard.csv
  walkforward.csv
```

## Canonical Paper Session Directory

Paper-backed executions currently produce a dedicated session directory:

```text
outputs/paper_sessions/<session_id>/
  session_metadata.json
  session_status.json
  config.json
  metrics.json
  report.json
  trades.csv
  run_report.md
  artifacts/
```

Paper sessions are operationally distinct from research runs and are not part of the shared run registry under `outputs/runs/`.

## Canonical Files

### `metadata.json`

Execution identity and context.

Typical fields:

- `run_id`
- `created_at`
- `mode`
- `status`
- `command`
- `config_path`
- `config_hash`
- `request_id`

### `config.json`

Resolved configuration used for the run.

Typical fields:

- `ticker`
- `start`
- `end`
- `interval`
- fee and slippage settings
- resolved strategy/runtime parameters

### `metrics.json`

Machine-readable summary metrics for ranking and comparison.

Typical fields:

- `status`
- `summary`
- `best_result`
- `leaderboard_size`

### `report.json`

Canonical public report artifact for downstream consumption.

Typical top-level sections:

- `schema_version`
- `artifact_type`
- `status`
- `header`
- `config_resolved`
- `results`
- `artifacts`
- `summary`

## Quantitative Provenance and Authority

`schema_version` continues to describe JSON structure. New run, sweep,
walk-forward, paper, and forward artifacts additionally publish a distinct
`quantitative_contract`, `artifact_identity`, and
`canonical_metric_payload` on their canonical metadata/metrics/report
surfaces (and inside `report.json.machine_contract` when present).

The quantitative contract version is `1.0` and identifies these policies:

- `oos_equity_stitching: continuous_compounding_v1`
- `forward_resume_accounting: exactly_once_v1`
- `fee_and_slippage: notional_adverse_price_v1`
- `annualization: interval_timestamp_validated_v1`

Each policy records `applied`, `not_applicable`, or, for annualization,
`unavailable` with a reason according to the artifact-type matrix.

`artifact_identity` combines the informational `run_id`, a normalized
relative artifact path, the full source Git commit, and a SHA-256 digest.
The digest is computed from canonical JSON containing the identity without
the digest, the quantitative contract, and the shared canonical metric
payload. Administrative timestamps, absolute filesystem paths, JSON
formatting, and key order do not affect it.

When a post-authority consumer reads a separate quantitative CSV or JSON
input, the canonical metric payload also contains one shared
`bound_quantitative_inputs` manifest. It binds the normalized content of
candidate leaderboards, walk-forward summaries, portfolio state, and forward
equity inputs. A missing binding, malformed input, or digest mismatch makes
the artifact ineligible before those values can affect selection or
promotion.

Non-editable package builds embed the full source Git commit at build time.
Explicit validated runtime sources take precedence:
`QUANTLAB_SOURCE_GIT_COMMIT`, `QUANTLAB_SOURCE_REPOSITORY`, and the full
`GITHUB_SHA` when `GITHUB_ACTIONS=true`. Otherwise, installed packages use
their embedded build commit and editable installs use verified
editable-install metadata. If no reliable full commit is available, artifact
production fails closed.

Authority is always derived by the shared resolver; an embedded
`authority_status` is not trusted. The states are:

- `current`: visible and eligible for ranking, normal comparison, forward
  selection, and promotion;
- `superseded`: visible but ineligible for all authority-bearing uses;
- `unknown_provenance`: visible but ineligible for all authority-bearing
  uses.

Legacy artifacts without recognized provenance remain readable and visible
as `unknown_provenance`.

A canonical provenance surface is classified as absent, present-valid, or
present-invalid. Any present `metadata.json`, `session_metadata.json`,
`metrics.json`, or `report.json` that is unreadable, malformed, truncated, or
not a JSON object makes authority `unknown_provenance`; it is never treated as
though the file were absent.

An optional non-destructive registry named
`quantitative_authority_registry.json` may live beside artifact directories.
It contains exact compound identities explicitly marked `superseded`.
Malformed, duplicate, conflicting, or ambiguous registry content fails
closed. The resolver precedence is invalid registry, exact supersession,
embedded contract/integrity validation, then legacy/missing provenance.
Classification never rewrites the artifact directory.

## `report.json.machine_contract`

The machine-facing contract is published inside `report.json` at:

```text
report.json.machine_contract
```

This is the shared public result surface for machine-driven `run` and `sweep` flows.

Expected fields include:

- `schema_version`
- `contract_type`
- `command`
- `status`
- `request_id`
- `run_id`
- `mode`
- `summary`
- `artifacts`

For plain `run`, `contract_type` is:

```text
quantlab.run.result
```

For plain `run`, the top-level `report.json.summary` should mirror the same core KPI block exposed through `report.json.machine_contract.summary`. The machine-facing canonical source remains `machine_contract`.

For `sweep`, `contract_type` is:

```text
quantlab.sweep.result
```

For paper-backed execution entered through `command: "run"`, `contract_type` is:

```text
quantlab.paper.result
```

In that case:

- the external invocation surface still remains `command: "run"`
- the produced artifact root is `outputs/paper_sessions/<session_id>/`
- the returned `run_id` is the paper session identifier

## Historical Run evidence (version 1.0)

New successful plain historical runs (`paper=false`) persist three additional
files in the canonical run directory. The CSVs contain the actual in-memory
frames from that execution, with original row order and values. The data source
is called once.

| File | Content |
|---|---|
| `historical_ohlcv.csv` | Normalized source OHLCV, after source adjustment and missing-value filtering, before indicator warmup. Contains available `open`, `high`, `low`, `close`, `volume` columns. |
| `historical_timeseries.csv` | Effective backtest rows after indicator warmup, including available OHLCV, indicators and the engine's per-bar columns below. |
| `historical_evidence_manifest.json` | Versioned coverage, source and exact CSV byte hashes. |

Both CSVs use UTF-8, LF line endings and a leading `timestamp` column containing
ISO 8601 strings from their original index. A timezone-aware timestamp retains
its offset and a naive timestamp retains its source semantics without an
invented timezone. Timestamps refer to source bars, not submission or order
timestamps. OHLC prices are in the ticker's quoted units, volume uses the source
unit, and indicators use the existing strategy's representations.

The effective series includes these existing engine columns.

| Column | Meaning / unit |
|---|---|
| `signal` | Aligned strategy signal (-1 sell, 0 none, +1 buy). |
| `position` | Simulated position after the current bar (0 flat, 1 long). |
| `trade` | Position transition (-1 exit, 0 unchanged, +1 entry). Nonzero rows count simulated movements, including an entry still open at the end. |
| `ret` | Fractional close-to-close return. |
| `strategy_ret` | Fractional gross strategy return using the previous bar's position. |
| `fees` | Fee amount in normalized equity units (initial capital 1.0), zero on bars without a transition. |
| `slip_cost` | Adverse execution-price fraction on transition bars (e.g. 8 bps = 0.0008), zero otherwise. The fraction is separate from monetary cost. |
| `strategy_ret_net` | Actual fractional net equity return per bar, including execution costs. |
| `equity` | Actual normalized mark-to-market equity, initially based on capital 1.0. |

Terminal open positions remain open. No closing transition, synthetic initial
equity row or round-trip trade ledger is generated. A zero-trade run still
contains the full effective series.

The manifest has `schema_version: "1.0"`, `run_id`, `ticker`, `interval`,
`data_source` (current source `yfinance`, with `auto_adjust: true`),
`requested.start` (inclusive) and `requested.end` (exclusive),
`observed` (source frame) and `effective` (backtest frame). Each of the latter
two contains the relative `file_name`, lowercase hexadecimal SHA-256
`sha256`, `rows`, `timestamp_min`, `timestamp_max`, `index_name` and
`timezone` (null for a naive index). `excluded_rows` records the difference in
row counts after indicator warmup/filtering. Requested coverage can differ from
observed coverage because the source determines data availability.

Verify the two exact CSV files offline from their containing run directory.

```python
import hashlib
import json
from pathlib import Path

root = Path(".")
manifest = json.loads((root / "historical_evidence_manifest.json").read_text(encoding="utf-8"))
for section, name in (
    ("observed", "historical_ohlcv.csv"),
    ("effective", "historical_timeseries.csv"),
):
    entry = manifest[section]
    digest = hashlib.sha256((root / name).read_bytes()).hexdigest()
    if entry["file_name"] != name or digest != entry["sha256"]:
        raise ValueError(f"Historical evidence integrity mismatch: {name}")
```

Changing even one CSV byte invalidates the corresponding manifest hash. The
manifest identifies these file bytes independently of the quantitative-authority
digest, which continues to bind the existing metric payload and policies.

The three filenames appear in the existing top-level report artifact list and,
as a complete set, under `machine_contract.artifacts` using the keys
`historical_ohlcv`, `historical_timeseries` and `historical_evidence_manifest`.
Discovery links identify the saved files. Use the manifest to verify integrity.
The CSVs and then the manifest must be written before the successful canonical
metadata, metrics and report are published. A write failure fails the launch and
can leave partial files in its new directory for inspection. A run-ID collision
fails before writing to the existing directory.

Older run directories remain readable with their existing artifact links.
There is no backfill of earlier runs.

## Shared Run Index

QuantLab maintains a shared run-history index under:

```text
outputs/runs/
  runs_index.csv
  runs_index.json
  runs_index.md
```

These files are refreshed automatically after successful:

- `run`
- `sweep`
- `forward`

Paper sessions are excluded from this shared run index.

They are intended as the read-only shared registry for browsing and integration.

The index exposes `quantitative_contract_version`, `authority_status`,
`authority_reason`, and the four eligibility flags. All parseable artifacts
remain visible, while normal comparison and `--runs-best` consider only
`current` evidence.

## Learned-Model Experiment Artifacts

Learned-model research uses a separate proposed artifact root:

```text
outputs/model_runs/<model_run_id>/
```

This root is intentionally separate from:

- `outputs/runs/<run_id>/`
- `outputs/paper_sessions/<session_id>/`

The initial N.0 contract defines these required artifacts:

```text
outputs/model_runs/<model_run_id>/
  dataset_manifest.json
  feature_manifest.json
  model_config.json
  training_summary.json
```

These artifacts do not replace `report.json`.

For N.0:

- `training_summary.json` is the primary learned-model summary artifact
- future downstream strategy or backtest evaluation may produce normal QuantLab `report.json` artifacts
- learned-model outputs must not become paper or execution actions without downstream validation and promotion gates

For the detailed N.0 contract, see [learned-model-artifact-contract.md](./learned-model-artifact-contract.md).

## Paper Session Status Contract

`session_status.json` is the canonical lifecycle artifact for paper sessions.

Expected fields include:

- `session_id`
- `status`
- `started_at`
- `updated_at`
- `finished_at` when terminal
- `terminal`
- `status_reason`
- `duration_seconds` when timing can be computed
- `error_type` and `message` when non-success

Stable `status_reason` values currently include:

- `active`
- `completed`
- `exception`
- `operator_abort`

## Legacy Compatibility

QuantLab keeps legacy read compatibility for older consumers:

- `meta.json` remains readable as a legacy predecessor of `metadata.json`
- `run_report.json` remains readable as a legacy predecessor of `report.json`

New run-producing flows should treat these as legacy compatibility surfaces, not as the canonical write target.

## Health Surfaces

QuantLab exposes stable machine-facing health surfaces through the CLI.

### Version

```bash
python main.py --version
```

Returns a stable version string.

### Preflight

```bash
python main.py --check
```

Returns a deterministic JSON health summary for runtime validation.

Typical fields include:

- `status`
- `project_root`
- `main_path`
- `src_root`
- `interpreter`
- `venv_active`
- `quantlab_import`
- `python_version`
- `version`

### Machine Request Surface

```bash
python main.py --json-request '<payload>'
```

`--json-request` remains the primary smoke-validation and machine-to-machine invocation surface for integration work.

Optional lifecycle signalling:

```bash
python main.py --json-request '<payload>' --signal-file path/to/signals.jsonl
```

Signal compatibility note:

- when `command: "run"` is combined with paper execution, signals still use `mode = "run"` to preserve the external contract
- paper-specific identity should be inferred from the paper-session artifact root and from `report.json.machine_contract.contract_type`

## Stability Notes

- `report.json` is the canonical public artifact
- `report.json.machine_contract` is the canonical machine-facing result block
- for plain `run`, top-level `summary` mirrors `machine_contract.summary` for compatibility
- `runs_index.csv/json/md` is the canonical shared run registry
- paper sessions use a separate artifact root and do not currently participate in the shared run registry
- legacy artifacts remain readable but are not the preferred write target for new flows
