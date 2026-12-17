import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFixture, waitFor } from './fixture.mjs';
import { startModel } from './model.mjs';
import { realClock } from './real-clock.mjs';
import { reported, runProcess, writeReport } from './scope.mjs';
import { withUiSession } from './ui.mjs';
import { paseoPackages } from './paseo-versions.mjs';
const here=dirname(fileURLToPath(import.meta.url)), plugin=resolve(here,'../..');
if (process.argv.includes('--help')) {
  console.log('node --no-maglev tests/simulation/browser.mjs --playwright /path/to/playwright-core/index.mjs --browser /path/to/chromium [--paseo <version>] [--report-dir /results]');
  process.exit(0);
}
const value=(name, fallback)=>{const at=process.argv.indexOf(name); return at<0 ? fallback : process.argv[at+1];};
const playwright=value('--playwright'), executablePath=value('--browser');
assert(playwright && executablePath, 'Specify --playwright /path/to/playwright-core/index.mjs and --browser /path/to/chromium');
const { chromium }=await import(pathToFileURL(resolve(playwright)));
const req=createRequire(join(plugin,'tests/simulation/package.json'));
const version=value('--paseo','0.16.2');
const alias=paseoPackages.get(version);
assert(alias, `Unsupported Paseo version: ${version}`);
const reportDir=join(resolve(value('--report-dir',join(plugin,'test-results'))),`browser-${version}`);
await mkdir(reportDir,{recursive:true});
const root=await mkdtemp(join(tmpdir(),'paseo-ui-validation-'));
// The run's clock: every wait and stamp of this run reads it.
const clock = realClock;
// How long a check waits for one step of the daemon, Claude or the plugin
// when the step names no limit of its own: seconds on a loaded CI runner, so
// this only bounds a step that hangs.
const STEP_MS = 45_000;
let fixture;
const report={version, platform:process.platform, arch:process.arch, node:process.version, checks:[], sources:{}, startedAt:new Date(clock.wallNow()).toISOString()};
await runProcess(async scope => {
 for (const path of ['index.client.tsx','client/conversation.tsx','client/compact-submission.ts','client/conversations.tsx','client/format.ts','client/cadence.ts','client/clock.ts','client/surface.ts','client/session-state.ts','client/state-events.ts','client/settings-list.ts','client/settings.tsx','client/toggle.tsx','index.server.ts',
   'server/cache.ts','server/observer.ts','server/observer-source.mjs','server/observer-assets.generated.ts',
   'server/gateway.ts','server/scheduler.ts','server/model.ts','server/store.ts','server/state-changes.ts','server/operations.ts',
   'server/retention.ts','server/deadline.ts','shared/rpc.ts','shared/providers.ts','shared/settings.ts',
   'paseo-plugin.json','package.json','tests/simulation/fixture.mjs','tests/simulation/model.mjs','tests/simulation/paseo-versions.mjs','tests/simulation/ui.mjs','tests/simulation/browser.main.mjs']) {
   report.sources[path]=createHash('sha256').update(await readFile(join(plugin,path))).digest('hex');
 }
 const model=await scope.use('model',()=>startModel({ clock }),started=>started.close());
 fixture=await startFixture({scope,root,plugin,cliPackage:req.resolve(`${alias}/package.json`),appVersion:version,binary:join(req.resolve(`@anthropic-ai/claude-code-${process.platform}-${process.arch}/package.json`),process.platform === 'win32' ? '../claude.exe' : '../claude'),model,reportDir,webUi:true});
 const id=await fixture.agent(); await fixture.turn(id,'UI_READY: reply without tools.');
 await waitFor(async()=> (await fixture.row(id)).status==='scheduled', 'UI reservation', STEP_MS, fixture.waits);
 // The run owns the signals, so the browser's own handlers stay off.
 const browser=await scope.use('browser',()=>chromium.launch({headless:true,executablePath:resolve(executablePath),args:['--no-sandbox'],
   handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false}),launched=>launched.close());
 report.chromium=browser.version();
 await withUiSession(await browser.newPage(), async (page) => {
  await page.goto('http://'+fixture.target,{waitUntil:'domcontentloaded'});
  await page.getByText('Auto Compact simulation',{exact:true}).first().click();
  await page.getByText('Compact 55m',{exact:true}).first().click();
  await page.getByText('Skip this time',{exact:true}).click();
  await page.getByText('Undo skip',{exact:true}).waitFor();
  assert.equal((await fixture.row(id)).status,'skipped'); report.checks.push('Skip updates UI and daemon state');
  await page.getByText('Undo skip',{exact:true}).click();
  await waitFor(async()=> (await fixture.row(id)).status==='scheduled','UI undo', STEP_MS, fixture.waits);
  report.checks.push('Undo restores reservation');
  await page.getByText('Compact now',{exact:true}).click();
  await page.getByText('Confirm compact',{exact:true}).click();
  const completed=await waitFor(async()=>{const row=await fixture.row(id); return row.status==='completed' ? row : null;},'UI compact completion',60000, fixture.waits);
  assert(completed.operationId); report.checks.push('Compact now completes through native session');
  await page.reload({waitUntil:'domcontentloaded'});
  await page.getByText('Auto Compact simulation',{exact:true}).first().click();
  await page.getByText('Context manually compacted',{exact:true}).waitFor();
  await page.getByText('Compact on',{exact:true}).first().click();
  await page.getByText(/^Last compaction:/).waitFor();
  const body=await page.locator('body').innerText();
  assert.doesNotMatch(body, /Request status unconfirmed|compaction failed/i);
  report.finalBody=body; await page.screenshot({path:join(reportDir,'completed.png')});
  report.checks.push('Conversation remount after completion');
 });
}, {
 clock,
 // The temporary root goes only after a run with no failure.
 retention:()=>fixture.remove(),
 publish(outcome) {
  Object.assign(report,reported(outcome)); report.finishedAt=new Date(clock.wallNow()).toISOString();
  writeReport(join(reportDir,'report.json'),JSON.stringify(report,null,2)+'\n');
  if (report.error) console.error(report.error);
  console.log(`${report.result.toUpperCase()}: ${report.checks.length} browser checks; ${join(reportDir,'report.json')}`);
 },
});
