// From desktop after npm run build: npx --no-install electron tests/guided-launch.electron.cjs
// Exercise the built renderer and preload with deterministic IPC responses. No server or real jobs.
const assert = require('node:assert/strict');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { createMainWindow } = require('../main/window.js');

const endpoint = '/api/launch-control';
const config = 'configs/experiments/sample.yaml';
const posts = [];
let online = false;
let jobs = [];
let accept;

ipcMain.handle('quantlab:get-workspace-state', () => ({ status: 'ready', logs: [] }));
ipcMain.handle('quantlab:get-shell-workspace-store', () => ({
  tabs: [{ id: 'launch', kind: 'launch', title: 'Launch' }], active_tab_id: 'launch',
}));
for (const channel of ['save-shell-workspace-store', 'get-candidates-store', 'get-sweep-decision-store']) {
  ipcMain.handle('quantlab:' + channel, () => ({}));
}
ipcMain.handle('quantlab:read-project-json', () => ({ runs: [] }));
ipcMain.handle('quantlab:list-directory', () => ({ entries: [{ kind: 'file', name: config, relative_path: config }] }));
ipcMain.handle('quantlab:read-project-text', () => 'ticker: BTC-USD\ninterval: 1wk\nparam_grid:\n  fee: [1]');
ipcMain.handle('quantlab:request-json', (_, route) => {
  if (route !== endpoint) return {};
  return online ? { jobs } : { ok: false, error: 'Offline' };
});
ipcMain.handle('quantlab:post-json', (_, route, payload) => {
  posts.push({ route, payload });
  if (posts.length === 1) return { ok: false, error: 'Local API token is not configured.' };
  if (payload.command === 'sweep') return { status: 'accepted' };
  return new Promise(resolve => { accept = resolve; });
});

async function run() {
  const win = createMainWindow({ BrowserWindow, desktopRoot: path.join(__dirname, '..'), isSmokeRun: true, onClosed() {} });
  await new Promise(resolve => win.webContents.once('did-finish-load', resolve));
  const evaluate = script => win.webContents.executeJavaScript(script);
  const wait = async condition => {
    for (let i = 0; i < 100; i++) {
      if (await evaluate(condition)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('Timed out waiting for ' + condition);
  };
  const submit = 'document.querySelector(".launch-scenario-form button[type=submit]")';
  const refresh = () => evaluate('document.querySelector(".launch-queue-panel .artifact-top button").click()');
  const status = 'document.querySelector(".launch-queue-panel [role=status]")?.textContent';
  await wait(submit + '?.disabled');
  await evaluate(submit + '.click()');
  assert.equal(posts.length, 0);
  online = true;
  await refresh();
  await wait('!' + submit + '.disabled');
  await evaluate('const template = document.querySelector("#guided-template-select"); template.selectedIndex = 1; template.dispatchEvent(new Event("change", { bubbles: true }))');
  await wait('document.querySelector("#guided-ticker").value === "BTC-USD"');
  const preview = await evaluate('JSON.parse(document.querySelector(".launch-scenario-form pre").textContent)');
  assert.equal(preview.params.interval, '1wk');
  assert.equal(preview.command, 'run');
  assert.equal(preview.params.paper, false);
  await evaluate(submit + '.click()');
  await wait('document.querySelector("[role=alert]")?.textContent.includes("Authentication failed")');
  await evaluate('const form = document.querySelector(".launch-scenario-form"); form.requestSubmit(); form.requestSubmit()');
  await wait(submit + '.disabled');
  assert.deepEqual(posts, Array(2).fill({ route: endpoint, payload: preview }));
  const job = { request_id: 'guided-1', command: 'run', status: 'running' };
  jobs = [{ request_id: 'other', status: 'succeeded', run_id: 'wrong' }, job];
  accept({ status: 'accepted', job });
  await wait(status + '?.includes("guided-1 · In flight")');
  job.status = 'failed';
  await refresh();
  await wait(status + '?.includes("guided-1 · Failed")');
  await evaluate('document.querySelector(".launch-pane .tab-pill:nth-child(2)").click()');
  await wait('!!document.querySelector("#launch-config-select")');
  await evaluate('document.querySelector(".launch-form button[type=submit]").click()');
  await wait('document.body.textContent.includes("Launch accepted.")');
  assert.equal(posts.length, 3);
  assert.deepEqual(posts[2], { route: endpoint, payload: { command: 'sweep', params: { config_path: config } } });
  await evaluate('document.querySelectorAll(".launch-job-item")[1].click()');
  await wait('document.querySelector(".job-launch-review-shell h3")?.textContent === "guided-1"');
  console.log('PASS Guided offline, template, auth, preview/POST, double submit, job tracking, failure, Direct YAML Sweep, review');
}

app.whenReady().then(run).then(() => app.exit(0), error => {
  console.error(error);
  app.exit(1);
});
