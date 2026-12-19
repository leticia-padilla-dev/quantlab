import React, { useEffect, useRef, useState } from 'react';
import {
  builderStateToConfig, extractTemplateFromYaml, guidedValidationError,
  GUIDED_DEFAULTS, GUIDED_INTERVALS, type GuidedFields,
} from '../modules/guided-launch';
import type { LaunchTab } from '../../shared/models/tab';
import type { SnapshotStatus } from '../../shared/models/snapshot';
import { useSnapshot } from '../hooks/useSnapshot.js';
import { formatDateTime, formatCount, titleCase } from '../modules/utils';
import { useQuantLab as _useQuantLab } from './QuantLabContext';

// QuantLabContext is a JS file; cast to any so strict-mode TSX can consume it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const useQuantLab = _useQuantLab as () => any;

// ── Local helpers ─────────────────────────────────────────────────────────────

type Signal = { label: string; tone: string };

function launchSignal(status: string | undefined): Signal {
  const v = (status ?? '').toLowerCase();
  if (!v || v === 'none') return { label: 'Pending', tone: 'tone-warning' };
  if (v.includes('succeeded')) return { label: 'Completed', tone: 'tone-positive' };
  if (v.includes('failed')) return { label: 'Failed', tone: 'tone-negative' };
  if (v.includes('running') || v.includes('queued') || v.includes('pending')) return { label: 'In flight', tone: 'tone-warning' };
  return { label: titleCase(status ?? ''), tone: 'tone-warning' };
}

// ── Backend diagnostic classification ────────────────────────────────────────
//
// Uses live snapshot status and endpointErrors from a useSnapshot hook call
// inside LaunchPane. LaunchPane calls useSnapshot unconditionally so diagnostics
// work even when SystemPane is not mounted.
//
// GET diagnostics cannot establish POST authorization. Guided handles IPC auth failures on submit.
// Direct submit blocking:
//   token_missing  → block (IPC always throws before network)
//   api_unreachable → warn only (snapshot may be stale; let user try)
//   api_degraded   → warn only (launch-control might still work)

const DEFAULT_RESEARCH_UI_SERVER_URL = 'http://127.0.0.1:8000';

type LaunchBackendState = 'online' | 'connecting' | 'token_missing' | 'api_unreachable' | 'api_degraded';

type LaunchBackendDiagnostic = {
  state: LaunchBackendState;
  label: string;
  tone: 'tone-positive' | 'tone-warning' | 'tone-negative';
  explanation: string;
  action: string | null;
  failedEndpoints: string[];
  blocksDirectSubmit: boolean;
};

function hasTokenError(endpointErrors: Record<string, string>, snapshotError: string | null | undefined): boolean {
  const needle = 'token is not configured';
  if (snapshotError?.toLowerCase().includes(needle)) return true;
  return Object.values(endpointErrors).some((msg) => msg?.toLowerCase().includes(needle));
}

function classifyLaunchBackendDiagnostic(
  snapshotStatus: Partial<SnapshotStatus>,
  endpointErrors: Record<string, string>,
  serverUrl: string | null,
): LaunchBackendDiagnostic {
  const failedEndpoints = Object.keys(endpointErrors);

  if (hasTokenError(endpointErrors, snapshotStatus.error)) {
    return {
      state: 'token_missing',
      label: 'Auth token not configured',
      tone: 'tone-negative',
      explanation: 'The local API token is missing. The desktop cannot authenticate with the backend.',
      action: 'Set QUANTLAB_LOCAL_API_TOKEN in your environment before starting the desktop.',
      failedEndpoints,
      blocksDirectSubmit: true,
    };
  }

  if (snapshotStatus.status === 'ok') {
    return {
      state: 'online',
      label: 'Backend online',
      tone: 'tone-positive',
      explanation: serverUrl ? `Connected at ${serverUrl}.` : `Connected at ${DEFAULT_RESEARCH_UI_SERVER_URL}.`,
      action: null,
      failedEndpoints: [],
      blocksDirectSubmit: false,
    };
  }

  if (snapshotStatus.status === 'degraded') {
    return {
      state: 'api_degraded',
      label: 'Backend partially available',
      tone: 'tone-warning',
      explanation: snapshotStatus.error
        ? `Some endpoints are failing: ${snapshotStatus.error}`
        : 'Some required API endpoints are not responding.',
      action: 'Check backend logs. Some features may be limited.',
      failedEndpoints,
      blocksDirectSubmit: false,
    };
  }

  if (snapshotStatus.status === 'error') {
    return {
      state: 'api_unreachable',
      label: 'Backend not running',
      tone: 'tone-negative',
      explanation: 'The research backend is not responding to API requests.',
      action: 'Start it from the repo root: python research_ui/server.py',
      failedEndpoints,
      blocksDirectSubmit: false,
    };
  }

  // idle — not yet polled or URL resolved
  return {
    state: 'connecting',
    label: 'Connecting…',
    tone: 'tone-warning',
    explanation: 'Waiting for the first backend response.',
    action: null,
    failedEndpoints: [],
    blocksDirectSubmit: false,
  };
}

// ── Shared config file loading hook ──────────────────────────────────────────

const EXPERIMENTS_CONFIG_DIR = 'configs/experiments';
const CUSTOM_CONFIG_VALUE = '__custom__';

type ConfigOption = { name: string; path: string };
type ConfigLoadStatus = 'loading' | 'ready' | 'empty';

function useConfigOptions(): { options: ConfigOption[]; status: ConfigLoadStatus } {
  const [options, setOptions] = useState<ConfigOption[]>([]);
  const [status, setStatus] = useState<ConfigLoadStatus>('loading');

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const listing = await window.quantlabDesktop.listDirectory(EXPERIMENTS_CONFIG_DIR, 1);
        const loaded = (listing.entries || [])
          .filter((e: any) => e.kind === 'file' && /\.(ya?ml|json)$/i.test(e.name || ''))
          .map((e: any) => ({ name: e.relative_path || e.name, path: e.relative_path || e.path || e.name }))
          .sort((a: ConfigOption, b: ConfigOption) => a.path.localeCompare(b.path));
        if (cancelled) return;
        setOptions(loaded);
        setStatus(loaded.length ? 'ready' : 'empty');
      } catch {
        if (cancelled) return;
        setOptions([]);
        setStatus('empty');
      }
    }
    load();
    return () => { cancelled = true; };
  }, []);

  return { options, status };
}

// ── Sub-components ────────────────────────────────────────────────────────────

function SummaryCard({ label, value, tone = '' }: { label: string; value: string; tone?: string }) {
  return (
    <article className={`summary-card ${tone}`}>
      <div className="label">{label}</div>
      <div className={`value ${tone}`}>{value}</div>
    </article>
  );
}

function JobCard({ job, onOpen }: { job: any; onOpen: () => void }) {
  const sig = launchSignal(job.status);
  return (
    <button className="system-job-item launch-job-item" type="button" onClick={onOpen}>
      <div className="system-job-top">
        <strong>{titleCase(job.command ?? 'unknown')}</strong>
        <span className={sig.tone}>{sig.label}</span>
      </div>
      <div className="artifact-meta">
        {job.request_id ?? '-'}{job.run_id ? ` · ${job.run_id}` : ''}
      </div>
      <div className="artifact-meta">
        {job.summary ?? 'No summary'} · {formatDateTime(job.created_at ?? job.started_at)}
      </div>
    </button>
  );
}

function FilePreview({ content, error, loading }: { content: string | null; error: string | null; loading: boolean }) {
  if (loading) return <div className="artifact-meta">Loading file…</div>;
  if (error)   return <div className="artifact-meta" style={{ color: 'var(--danger)' }}>{error}</div>;
  if (!content) return null;
  return (
    <pre className="artifact-meta launch-file-preview-pre">
      {content}
    </pre>
  );
}

// ── Backend diagnostic panel ──────────────────────────────────────────────────

function BackendDiagnosticPanel({ diagnostic }: { diagnostic: LaunchBackendDiagnostic }) {
  return (
    <div className={`ops-callout ${diagnostic.tone}`} style={{ marginBottom: '12px' }}>
      <strong>{diagnostic.label}</strong>
      {' — '}{diagnostic.explanation}
      {diagnostic.action && (
        <div className="artifact-meta" style={{ marginTop: '4px' }}>
          {diagnostic.action}
        </div>
      )}
      {diagnostic.failedEndpoints.length > 0 && (
        <div className="artifact-meta" style={{ marginTop: '4px' }}>
          Failed endpoints: {diagnostic.failedEndpoints.join(', ')}
        </div>
      )}
    </div>
  );
}

// ── Guided builder tab ────────────────────────────────────────────────────────

function GuidedBuilderTab({ configOptions, configLoadStatus, diagnostic, queueAvailable, busy, onSubmit }: {
  configOptions: ConfigOption[];
  configLoadStatus: ConfigLoadStatus;
  diagnostic: LaunchBackendDiagnostic;
  queueAvailable: boolean;
  busy: boolean;
  onSubmit: (payload: ReturnType<typeof builderStateToConfig>) => void;
}) {
  const [fields, setFields] = useState(GUIDED_DEFAULTS);
  const [templatePath, setTemplatePath] = useState(CUSTOM_CONFIG_VALUE);
  const [templateStatus, setTemplateStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [loadedKeys, setLoadedKeys] = useState<string[]>([]);

  async function selectTemplate(path: string) {
    setTemplatePath(path);
    setFields(GUIDED_DEFAULTS);
    setLoadedKeys([]);
    if (path === CUSTOM_CONFIG_VALUE) {
      setTemplateStatus('idle');
      return;
    }
    setTemplateStatus('loading');
    try {
      const template = extractTemplateFromYaml(await window.quantlabDesktop.readProjectText(path));
      setFields({ ...GUIDED_DEFAULTS, ...template });
      setLoadedKeys(Object.keys(template));
      setTemplateStatus('ready');
    } catch {
      setTemplateStatus('error');
    }
  }

  const payload = builderStateToConfig(fields);
  const validationError = guidedValidationError(payload.params);
  const locked = busy || templateStatus === 'loading';
  const blocked = locked || templateStatus === 'error' || !!validationError || !queueAvailable;
  const set = (key: keyof GuidedFields, value: string) => setFields(prev => ({ ...prev, [key]: value }));

  return (
    <section className="artifact-panel launch-scenario-card">
      <div className="launch-scenario-head">
        <div>
          <div className="section-label">Guided</div>
          <h3>Historical backtest</h3>
          <p className="artifact-meta">
            Run the built-in RSI / MA / ATR strategy with engine defaults for fees and slippage.
          </p>
        </div>
      </div>
      {queueAvailable ? (
        <div className="artifact-meta">Launch queue connected. Desktop checks authentication on submit.</div>
      ) : diagnostic.state === 'online' || diagnostic.state === 'api_degraded' ? (
        <div className="ops-callout tone-warning">Launch queue unavailable. Refresh the queue before submitting.</div>
      ) : (
        <BackendDiagnosticPanel diagnostic={diagnostic} />
      )}
      <form className="launch-form launch-scenario-form" onSubmit={(event) => {
        event.preventDefault();
        if (!blocked) onSubmit(payload);
      }}>
        <div className="launch-form-row launch-form-row-wide">
          <label className="launch-label" htmlFor="guided-template-select">Preload from YAML</label>
          <select id="guided-template-select" className="launch-input" value={templatePath}
            disabled={locked || configLoadStatus === 'loading'} onChange={e => selectTemplate(e.target.value)}>
            <option value={CUSTOM_CONFIG_VALUE}>No template — use defaults</option>
            {configOptions.filter(o => /\.ya?ml$/i.test(o.path)).map(o => (
              <option key={o.path} value={o.path}>{o.path}</option>
            ))}
          </select>
          <div className="launch-hint">
            Selecting a file resets the form and copies only the fields below. Strategy settings, grids and splits are ignored.
          </div>
          {templateStatus === 'loading' && <div role="status">Reading template…</div>}
          {templateStatus === 'error' && <div role="alert">Could not read the file. Choose another template or use defaults.</div>}
          {templateStatus === 'ready' && (
            <div className="artifact-meta">{loadedKeys.length ? 'Preloaded ' + loadedKeys.join(', ') : 'No matching fields. Using defaults.'}</div>
          )}
        </div>
        <div className="launch-form-row">
          <label className="launch-label" htmlFor="guided-ticker">Ticker</label>
          <input id="guided-ticker" className="launch-input" required disabled={locked}
            value={fields.ticker} onChange={e => set('ticker', e.target.value)} />
        </div>
        <div className="launch-form-row">
          <label className="launch-label" htmlFor="guided-interval">Interval</label>
          <select id="guided-interval" className="launch-input" disabled={locked}
            value={fields.interval} onChange={e => set('interval', e.target.value)}>
            {!GUIDED_INTERVALS.includes(fields.interval) && <option disabled value={fields.interval}>{fields.interval} (unsupported)</option>}
            {GUIDED_INTERVALS.map(interval => <option key={interval}>{interval}</option>)}
          </select>
          <div className="launch-hint">Data coverage varies by ticker and date range. Intraday history is limited.</div>
        </div>
        {(['start', 'end'] as const).map(key => (
          <div key={key} className="launch-form-row">
            <label className="launch-label" htmlFor={'guided-' + key}>{key === 'start' ? 'Start (inclusive)' : 'End (exclusive)'}</label>
            <input id={'guided-' + key} className="launch-input" type="date" required disabled={locked}
              value={fields[key]} onChange={e => set(key, e.target.value)} />
          </div>
        ))}
        <div className="launch-form-row launch-form-row-wide">
          <span className="launch-label">Request preview</span>
          <pre className="artifact-meta launch-file-preview-pre">{JSON.stringify(payload, null, 2)}</pre>
          {validationError && <div role="alert" className="tone-warning">{validationError}</div>}
          <div className="workflow-actions">
            <button type="submit" className="ghost-btn" disabled={blocked}
              onClick={event => { if (event.detail > 1) event.preventDefault(); }}>
              {busy ? 'Submitting…' : 'Submit backtest'}
            </button>
          </div>
        </div>
      </form>
    </section>
  );
}

// ── Direct YAML tab ───────────────────────────────────────────────────────────

function DirectYamlTab({ onRefresh, configOptions, configLoadStatus, diagnostic }: {
  onRefresh: () => void;
  configOptions: ConfigOption[];
  configLoadStatus: ConfigLoadStatus;
  diagnostic: LaunchBackendDiagnostic;
}) {
  const [command, setCommand] = useState<'run' | 'sweep'>('sweep');
  const [configPath, setConfigPath] = useState('');
  const [configSelection, setConfigSelection] = useState(CUSTOM_CONFIG_VALUE);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // File preview state — populated via readProjectText when a file is selected.
  const [previewContent, setPreviewContent] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [showPreview, setShowPreview] = useState(false);

  // Seed first config when options arrive.
  useEffect(() => {
    if (configOptions.length && configPath === '' && configSelection === CUSTOM_CONFIG_VALUE) {
      setConfigSelection(configOptions[0].path);
      setConfigPath(configOptions[0].path);
    }
  }, [configOptions]);

  // Read file content whenever selection changes to a real path.
  useEffect(() => {
    if (configSelection === CUSTOM_CONFIG_VALUE || !configSelection) {
      setPreviewContent(null);
      setPreviewError(null);
      return;
    }
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewContent(null);
    setPreviewError(null);
    window.quantlabDesktop.readProjectText(configSelection)
      .then((text: string) => {
        if (cancelled) return;
        setPreviewContent(text || '(empty file)');
        setPreviewLoading(false);
      })
      .catch((err: any) => {
        if (cancelled) return;
        setPreviewError(`Could not read file: ${err?.message ?? configSelection}`);
        setPreviewLoading(false);
      });
    return () => { cancelled = true; };
  }, [configSelection]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setStatus('Submitting…');
    try {
      const params: Record<string, string> = {};
      if (command === 'sweep' && configPath.trim()) params.config_path = configPath.trim();
      const result = await window.quantlabDesktop.postJson('/api/launch-control', { command, params }) as any;
      setStatus(result?.message ?? 'Launch accepted.');
      setConfigPath('');
      await onRefresh();
    } catch (err: any) {
      setStatus(`Error: ${err?.message ?? 'Launch failed.'}`);
    } finally {
      setBusy(false);
    }
  };

  const hasPreviewable = configSelection !== CUSTOM_CONFIG_VALUE && configSelection;
  const submitBlocked = busy || diagnostic.blocksDirectSubmit || (command === 'sweep' && !configPath.trim());

  return (
    <section className="artifact-panel">
      <div className="section-label">Direct YAML</div>
      <h3>Submit from config file</h3>
      <p className="artifact-meta" style={{ marginBottom: '14px' }}>
        Select or enter an existing config path and submit directly.
      </p>
      <BackendDiagnosticPanel diagnostic={diagnostic} />
      <form className="launch-form" onSubmit={handleSubmit}>
        <div className="launch-form-row">
          <label className="launch-label">Command</label>
          <div className="workflow-actions">
            <button
              type="button"
              className={`ghost-btn ${command === 'run' ? 'is-selected' : ''}`}
              onClick={() => setCommand('run')}
            >
              Run
            </button>
            <button
              type="button"
              className={`ghost-btn ${command === 'sweep' ? 'is-selected' : ''}`}
              onClick={() => setCommand('sweep')}
            >
              Sweep
            </button>
          </div>
        </div>
        {command === 'sweep' && (
          <div className="launch-form-row">
            <label className="launch-label" htmlFor={configOptions.length ? 'launch-config-select' : 'launch-config-path'}>
              Config path
            </label>
            <div className="launch-config-stack">
              {configOptions.length ? (
                <select
                  id="launch-config-select"
                  className="launch-input"
                  value={configSelection}
                  onChange={(e) => {
                    const next = e.target.value;
                    setConfigSelection(next);
                    setConfigPath(next === CUSTOM_CONFIG_VALUE ? '' : next);
                  }}
                  disabled={busy}
                >
                  {configOptions.map((o) => (
                    <option key={o.path} value={o.path}>{o.path}</option>
                  ))}
                  <option value={CUSTOM_CONFIG_VALUE}>Custom path…</option>
                </select>
              ) : (
                <div className="artifact-meta">
                  {configLoadStatus === 'loading'
                    ? 'Reading configs/experiments/...'
                    : 'No config files found in configs/experiments.'}
                </div>
              )}
              {(!configOptions.length || configSelection === CUSTOM_CONFIG_VALUE) && (
                <input
                  id="launch-config-path"
                  className="launch-input"
                  type="text"
                  placeholder="configs/experiments/my_config.yaml"
                  value={configPath}
                  onChange={(e) => setConfigPath(e.target.value)}
                  disabled={busy}
                />
              )}

              {/* File preview */}
              {hasPreviewable && (
                <div className="launch-file-preview">
                  <div className="launch-file-preview-head">
                    <span className="launch-label">File preview</span>
                    <button
                      type="button"
                      className="ghost-btn mini"
                      onClick={() => setShowPreview((v) => !v)}
                    >
                      {showPreview ? 'Hide' : 'Show'}
                    </button>
                  </div>
                  {showPreview && (
                    <FilePreview
                      content={previewContent}
                      error={previewError}
                      loading={previewLoading}
                    />
                  )}
                </div>
              )}
            </div>
          </div>
        )}
        <div className="workflow-actions" style={{ marginTop: '12px' }}>
          <button
            className="ghost-btn"
            type="submit"
            disabled={submitBlocked}
            title={diagnostic.blocksDirectSubmit ? diagnostic.action ?? diagnostic.label : undefined}
          >
            {busy ? 'Submitting…' : 'Submit'}
          </button>
        </div>
        {diagnostic.blocksDirectSubmit && (
          <div className="artifact-meta" style={{ marginTop: '6px' }}>
            Submit blocked: {diagnostic.label.toLowerCase()}.
          </div>
        )}
        {status && <div className={`ops-callout ${status.startsWith('Error') ? 'tone-negative' : 'tone-positive'}`} style={{ marginTop: '10px' }}>{status}</div>}
      </form>
    </section>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

type LaunchBuilderTab = 'guided' | 'direct-yaml';

export function LaunchPane({ tab: _tab }: { tab: LaunchTab }) {
  const ctx = useQuantLab();
  const { state, getJobs, getLatestRun, openTab, refreshRegistry } = ctx;

  const serverUrl: string | null = state.workspace?.serverUrl ?? null;

  // Backend diagnostics — unconditional useSnapshot call so Launch has live
  // connectivity state even when SystemPane is not mounted.
  const workspace = state.workspace ?? {};
  const workspaceServerUrl = typeof workspace.serverUrl === 'string' ? workspace.serverUrl.trim() : '';
  const researchUiServerUrl = workspaceServerUrl || DEFAULT_RESEARCH_UI_SERVER_URL;
  const nativeDiag = useSnapshot(researchUiServerUrl);
  // useSnapshot is a JS hook — cast to avoid string/SnapshotStatusValue mismatch.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const diagSnapshotStatus: Partial<SnapshotStatus> = (nativeDiag.snapshotStatus ?? {}) as any;
  const diagEndpointErrors: Record<string, string> = nativeDiag.endpointErrors ?? {};
  const diagnostic = classifyLaunchBackendDiagnostic(diagSnapshotStatus, diagEndpointErrors, serverUrl);

  const contextJobs: any[] = getJobs();
  const liveLaunchJobs = (nativeDiag.snapshot as any)?.launchControl?.jobs;
  const allJobs: any[] = Array.isArray(liveLaunchJobs) ? liveLaunchJobs : contextJobs;
  const recentJobs: any[] = allJobs.slice(0, 10);
  const latestRun = getLatestRun();
  const latestFailedJob = allJobs.find((j: any) => (j.status ?? '').toLowerCase().includes('failed')) ?? null;
  const totalJobs: number = allJobs.length;
  const failedCount = allJobs.filter((j: any) => (j.status ?? '').toLowerCase().includes('failed')).length;
  const inFlightCount = allJobs.filter((j: any) => {
    const s = (j.status ?? '').toLowerCase();
    return s.includes('running') || s.includes('queued') || s.includes('pending');
  }).length;

  const [activeBuilderTab, setActiveBuilderTab] = useState<LaunchBuilderTab>('guided');

  const submitting = useRef(false);
  const [guidedBusy, setGuidedBusy] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [acceptedId, setAcceptedId] = useState<string | null>(null);
  const guidedJob = acceptedId ? allJobs.find(job => job.request_id === acceptedId) : null;
  const queueAvailable = Array.isArray(liveLaunchJobs) && !diagEndpointErrors.launchControl
    && !diagnostic.blocksDirectSubmit;
  const completedRunId = guidedJob?.status === 'succeeded' ? guidedJob.run_id : null;

  useEffect(() => {
    if (completedRunId) void refreshRegistry();
  }, [completedRunId, refreshRegistry]);

  async function submitGuided(payload: ReturnType<typeof builderStateToConfig>) {
    if (submitting.current || !queueAvailable) return;
    submitting.current = true;
    setGuidedBusy(true);
    setSubmitError('');
    try {
      const result = await window.quantlabDesktop.postJson<{
        status?: string; job?: { request_id?: string };
      }>('/api/launch-control', payload);
      const id = result?.job?.request_id;
      if (result?.status !== 'accepted' || typeof id !== 'string' || !id.trim()) {
        setSubmitError('Acceptance could not be confirmed. Check the queue before retrying.');
      } else {
        setAcceptedId(id);
      }
    } catch (error) {
      // IPC errors can contain HTML from the server. Never echo a raw response.
      const message = error instanceof Error ? error.message : '';
      setSubmitError(/token|401|403|unauthorized|forbidden/i.test(message)
        ? 'Authentication failed. Check the local API token and restart Desktop.'
        : 'Could not confirm the launch. Check the backend and queue before retrying.');
    } finally {
      submitting.current = false;
      setGuidedBusy(false);
      void nativeDiag.refresh();
    }
  }

  // Shared config file discovery — lifted so both tabs share the same result.
  const { options: configOptions, status: configLoadStatus } = useConfigOptions();

  const openExternal = (path: string) => {
    const base = serverUrl ? serverUrl.replace(/\/$/, '') : '';
    if (typeof window.quantlabDesktop?.openExternal === 'function') {
      window.quantlabDesktop.openExternal(`${base}${path}`);
    }
  };

  return (
    <div className="tab-shell launch-pane">
      {/* Header */}
      <div className="artifact-top">
        <div>
          <div className="section-label">Launch control</div>
          <h3>Launch</h3>
          <div className="artifact-meta">
            Primary launch surface for run and sweep execution, queue review, and job log inspection.
            Browser runtime remains available only as a secondary bridge.
          </div>
        </div>
        <div className="artifact-actions">
          {serverUrl && (
            <button className="ghost-btn" type="button" onClick={() => openExternal('/research_ui/index.html#/launch')}>
              Open browser bridge
            </button>
          )}
          {latestRun?.run_id && (
            <button className="ghost-btn" type="button" onClick={() => openTab({ kind: 'run', runId: latestRun.run_id })}>
              Latest run
            </button>
          )}
          {recentJobs[0]?.request_id && (
            <button className="ghost-btn" type="button" onClick={() => openTab({ kind: 'job', requestId: recentJobs[0].request_id, job: recentJobs[0] })}>
              Latest job
            </button>
          )}
        </div>
      </div>

      {/* Summary cards */}
      <div className="tab-summary-grid">
        <SummaryCard label="Total jobs"   value={formatCount(totalJobs)}    tone={totalJobs ? 'tone-positive' : 'tone-warning'} />
        <SummaryCard label="In flight"    value={formatCount(inFlightCount)} tone={inFlightCount ? 'tone-warning' : ''} />
        <SummaryCard label="Failed"       value={formatCount(failedCount)}   tone={failedCount ? 'tone-negative' : 'tone-positive'} />
        <SummaryCard label="Latest run"   value={latestRun?.run_id ?? 'None'} tone={latestRun?.run_id ? 'tone-positive' : 'tone-warning'} />
        <SummaryCard label="Browser bridge" value={serverUrl ? 'Available' : 'Unavailable'} tone={serverUrl ? 'tone-positive' : 'tone-warning'} />
      </div>

      {/* Failed job callout */}
      {latestFailedJob && (
        <div className="ops-callout tone-warning" style={{ marginBottom: '16px' }}>
          Latest failed job: <strong>{latestFailedJob.request_id ?? '-'}</strong>
          {' · '}{titleCase(latestFailedJob.command ?? 'unknown')}
          <button
            className="ghost-btn mini"
            type="button"
            style={{ marginLeft: '12px' }}
            onClick={() => openTab({ kind: 'job', requestId: latestFailedJob.request_id, job: latestFailedJob })}
          >
            Review
          </button>
        </div>
      )}

      {/* Builder panel with Guided / Direct YAML tabs */}
      <div className="launch-builder-stack">
        <div>
          <div className="tab-pills" style={{ marginBottom: '12px' }}>
            <button
              className={`tab-pill ${activeBuilderTab === 'guided' ? 'is-active' : ''}`}
              type="button"
              onClick={() => setActiveBuilderTab('guided')}
            >
              Guided
            </button>
            <button
              className={`tab-pill ${activeBuilderTab === 'direct-yaml' ? 'is-active' : ''}`}
              type="button"
              onClick={() => setActiveBuilderTab('direct-yaml')}
            >
              Direct YAML
            </button>
          </div>

          {activeBuilderTab === 'guided' && (
            <GuidedBuilderTab
              busy={guidedBusy}
              queueAvailable={queueAvailable}
              onSubmit={submitGuided}
              configOptions={configOptions}
              configLoadStatus={configLoadStatus}
              diagnostic={diagnostic}
            />
          )}
          {activeBuilderTab === 'direct-yaml' && (
            <DirectYamlTab
              onRefresh={refreshRegistry}
              configOptions={configOptions}
              configLoadStatus={configLoadStatus}
              diagnostic={diagnostic}
            />
          )}
        </div>

        <section className="artifact-panel launch-queue-panel">
          <div className="section-label">Launch queue</div>
          <div className="artifact-top">
            <h3>Recent jobs</h3>
            <button type="button" className="ghost-btn mini" onClick={() => nativeDiag.refresh()}>Refresh queue</button>
          </div>
          {!queueAvailable && (
            <div className="ops-callout tone-warning" role="status">Guided submission is paused until the launch queue is available.</div>
          )}
          {submitError && <div role="alert" className="ops-callout tone-negative">{submitError}</div>}
          {acceptedId && (
            <div className="ops-callout" role="status">
              Last accepted backtest <strong>{acceptedId}</strong>
              {guidedJob ? (
                <>
                  {' · '}<span className={launchSignal(guidedJob.status).tone}>{launchSignal(guidedJob.status).label}</span>
                  <div className="workflow-actions">
                    <button className="ghost-btn mini" type="button"
                      onClick={() => openTab({ kind: 'job', requestId: acceptedId, job: guidedJob })}>
                      Review job
                    </button>
                    {completedRunId && (
                      <button className="ghost-btn mini" type="button"
                        onClick={() => openTab({ kind: 'run', runId: completedRunId })}>
                        Open run {completedRunId}
                      </button>
                    )}
                  </div>
                </>
              ) : ' · Awaiting queue update'}
            </div>
          )}
          {recentJobs.length ? (
            <div className="system-job-list launch-job-list">
              {recentJobs.map((job: any) => (
                <JobCard
                  key={job.request_id}
                  job={job}
                  onOpen={() => openTab({ kind: 'job', requestId: job.request_id, job })}
                />
              ))}
            </div>
          ) : (
            <div className="empty-state">
              No launch jobs are visible yet. Submit a run or sweep to get started.
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
