import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { CONTROL_IDS, PILL_TITLE } from '../client/controls.ts';

// The suites find the plugin's controls by these constants, so a control the
// client stops passing them to, or passes the wrong one, is found here before
// a rendered run. That each ID sits on its interactive element is the rendered
// runs' proof: no render-test tool exists in the repository.
const source = async path => ts.createSourceFile(path,
  await readFile(new URL(`../${path}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
// Every node of a source file, depth first.
function* nodes(node) {
  yield node;
  for (const child of node.getChildren()) yield* nodes(child);
}
// The CONTROL_IDS members a file reads, by name, once per read.
const readIds = file => [...nodes(file)]
  .filter(node => ts.isPropertyAccessExpression(node) && node.expression.getText() === 'CONTROL_IDS')
  .map(node => node.name.text);

test('the controls module names the pill title and one distinct test ID per control', () => {
  assert.equal(PILL_TITLE, 'Auto Compact');
  assert.deepEqual(CONTROL_IDS, {
    header: 'auto-compact-header',
    toggle: 'auto-compact-toggle',
    skip: 'auto-compact-skip',
    undoSkip: 'auto-compact-undo-skip',
    compactNow: 'auto-compact-now',
    confirmCompact: 'auto-compact-confirm',
  });
});

test('the conversation controls pass each test ID once, and the pill takes its title from the controls module', async () => {
  const conversation = await source('client/conversation.tsx');
  assert.deepEqual(readIds(conversation).sort(), Object.keys(CONTROL_IDS).sort());
  // The switch takes its ID from the conversation and sets it on its own
  // pressable, the element with the switch role.
  const toggle = await source('client/toggle.tsx');
  const switches = [...nodes(toggle)].filter(node => ts.isJsxAttributes(node) && node.properties.some(attribute =>
    ts.isJsxAttribute(attribute) && attribute.name.getText() === 'accessibilityRole' && attribute.initializer?.getText() === '"switch"'));
  assert.equal(switches.length, 1);
  assert(switches[0].properties.some(attribute => ts.isJsxAttribute(attribute) && attribute.name.getText() === 'testID'
    && attribute.initializer?.getText() === '{props.testID}'), 'the switch sets the test ID it is given');
  const conversations = await source('client/conversations.tsx');
  const titles = [...nodes(conversations)]
    .filter(node => ts.isPropertyAssignment(node) && node.name.getText() === 'title')
    .map(node => node.initializer.getText());
  assert.deepEqual(titles, ['PILL_TITLE']);
});
