// The packaged Paseo web client in a real Chromium against an isolated native
// daemon and the loopback model: Skip, Undo, a confirmed manual compact, and
// the conversation's remount after it.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runChecks } from './checks.mjs';
import { startFixture, waitFor } from './fixture.mjs';
import { startModel } from './model.mjs';
import { realClock } from './real-clock.mjs';
import { withUiSession } from './ui.mjs';
import { paseoPackages } from './paseo-versions.mjs';
import { MINUTE_MS, SECOND_MS } from '../../shared/units.ts';
import { CONTROL_IDS, PILL_TITLE } from '../../client/controls.ts';
const here=dirname(fileURLToPath(import.meta.url)), plugin=resolve(here,'../..');
if (process.argv.includes('--help')) {
  console.log('node --no-maglev tests/simulation/browser.mjs --playwright /path/to/playwright-core/index.mjs --browser /path/to/chromium [--paseo <version>] [--report-dir /results]');
  process.exit(0);
}
const value=(name, fallback)=>{const at=process.argv.indexOf(name); return at<0 ? fallback : process.argv[at+1];};
const playwright=value('--playwright'), executablePath=value('--browser');
assert(playwright && executablePath, 'Specify --playwright /path/to/playwright-core/index.mjs and --browser /path/to/chromium');
const req=createRequire(join(plugin,'tests/simulation/package.json'));
const version=value('--paseo','0.16.2');
const alias=paseoPackages.get(version);
assert(alias, `Unsupported Paseo version: ${version}`);
const reportDir=join(resolve(value('--report-dir',join(plugin,'test-results'))),`browser-${version}`);
// The run's clock: every wait and stamp of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, Claude or the plugin
// when the step names no limit of its own: seconds on a loaded CI runner, so
// this only bounds a step that hangs.
const STEP_MS = 45 * SECOND_MS;
// How long a native compaction may take from its request to its recorded
// outcome: Claude's compaction request, its summary turn and the plugin's
// settle, on a loaded CI runner.
const COMPACTION_MS = 2 * MINUTE_MS;
// The runner's own report fields, filled as the run learns them.
const extra = { version, chromium: null, requests: [] };
// Opens the conversation by the sidebar row of its own workspace.
async function openConversation(page, fixture, id) {
  await page.getByTestId(fixture.workspaceRow(id)).click();
}
// The plugin's composer pill, by its accessible name: the pill title.
const pill = page => page.getByRole('button', { name: PILL_TITLE, exact: true });
const control = (page, name) => page.getByTestId(CONTROL_IDS[name]);
await runChecks({
  name: 'browser', reportDir, clock, extra, rootPrefix: 'paseo-ui-validation-',
  async setup(scope, { temp, packaged }) {
    // The tools are found here, inside the loop, so one that is missing is
    // this run's setup failure in its report.
    const { chromium }=await import(pathToFileURL(resolve(playwright)));
    const cliPackage=req.resolve(`${alias}/package.json`);
    const binary=join(req.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`),process.platform === 'win32' ? '../claude.exe' : '../claude');
    const model=await startModel({ owner: scope.run, clock, ports: scope.run });
    extra.requests = model.requests;
    const fixture=await startFixture({scope,root:temp,packaged,cliPackage,appVersion:version,binary,model,reportDir,webUi:true});
    const id=await fixture.agent('claude', { ownWorkspace: true }); await fixture.turn(id,'UI_READY: reply without tools.');
    await waitFor(async()=> (await fixture.row(id)).status==='scheduled', 'UI reservation', STEP_MS, fixture.waits);
    // The run owns the signals, so the browser's own handlers stay off.
    const browser=await scope.use('browser',()=>chromium.launch({headless:true,executablePath:resolve(executablePath),args:['--no-sandbox'],
      handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false}),launched=>launched.close());
    extra.chromium=browser.version();
    // The run owns every approval a UI session starts, and keeps their evidence.
    return { fixture, id, page: await browser.newPage(), ui: { owner: scope.run, evidence: scope.run.evidence.approvals } };
  },
  checks: [
    { name: 'Skip updates UI and daemon state', run: ({ fixture, id, page, ui }) => withUiSession(page, async () => {
      await page.goto('http://'+fixture.target,{waitUntil:'domcontentloaded'});
      await openConversation(page, fixture, id);
      await pill(page).click();
      // The header counts down to the reservation; the switch is the conversation's own.
      assert.match(await control(page,'header').innerText(), /^Compact in \d+m$/);
      const toggle=control(page,'toggle');
      assert.equal(await toggle.getAttribute('role'),'switch');
      assert.equal(await toggle.getAttribute('aria-label'),'Auto compact this conversation');
      await control(page,'skip').click();
      await control(page,'undoSkip').waitFor();
      assert.equal((await fixture.row(id)).status,'skipped');
    }, ui) },
    { name: 'Undo restores reservation', run: ({ fixture, id, page, ui }) => withUiSession(page, async () => {
      await control(page,'undoSkip').click();
      await waitFor(async()=> (await fixture.row(id)).status==='scheduled','UI undo', STEP_MS, fixture.waits);
    }, ui) },
    { name: 'Compact now completes through native session', run: ({ fixture, id, page, ui }) => withUiSession(page, async () => {
      await control(page,'compactNow').click();
      await control(page,'confirmCompact').click();
      const completed=await waitFor(async()=>{const row=await fixture.row(id); return row.status==='completed' ? row : null;},'UI compact completion',COMPACTION_MS, fixture.waits);
      assert(completed.operationId);
    }, ui) },
    { name: 'Conversation remount after completion', run: ({ fixture, id, page, ui }) => withUiSession(page, async () => {
      await page.reload({waitUntil:'domcontentloaded'});
      await openConversation(page, fixture, id);
      await page.getByText('Context manually compacted',{exact:true}).waitFor();
      await pill(page).click();
      await page.getByText(/^Last compaction:/).waitFor();
      const body=await page.locator('body').innerText();
      assert.doesNotMatch(body, /Request status unconfirmed|compaction failed/i);
      await page.screenshot({path:join(reportDir,'completed.png')});
      return { body };
    }, ui) },
  ],
  // What the page showed when a check failed, read while the browser is still up.
  async diagnose({ page }) {
    await page.screenshot({ path: join(reportDir, 'failure.png') });
    return { body: await page.locator('body').innerText() };
  },
});
