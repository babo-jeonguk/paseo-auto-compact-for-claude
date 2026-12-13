import { createServer } from 'node:http';
import { once } from 'node:events';
import { failureOf } from '../../shared/wait-all.ts';

function userMessageTexts(message) {
  if (!message) return [];
  if (typeof message.content === 'string') return [message.content];
  return (message.content ?? [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text);
}

// Claude Code 2.1.337+ retries /compact once when the model's compaction reply omits
// <summary>...</summary>. Inspect the untruncated text blocks of the last user message
// (ignoring background <task-notification> blocks, which also contain <summary> tags).
function isCompactionPrompt(messages) {
  const lastUser = (messages ?? []).findLast(message => message?.role === 'user');
  return userMessageTexts(lastUser).some(text => {
    if (text.includes('<task-notification>')) return false;
    const start = text.indexOf('<summary>');
    return start >= 0 && text.indexOf('</summary>', start + '<summary>'.length) >= 0;
  });
}

// Only the external model is simulated. Paseo, Claude, the installed plugin,
// native transcripts and the automatic timer remain real.
// `scope` is a unit test's cleanup scope (tests/support/scope.ts), which closes the model when the test ends.
export async function startModel({ scope } = {}) {
  let ttl = '1h', nextGate, nextAgentBatch = false, nextBackgroundShell = false, notificationStep = 0, count = 0;
  const held = new Set();
  const requests = [];
  // What a request handler failed with, for the close to fail with.
  const failures = [];
  const server = createServer(async (req, res) => {
    // Stamped on arrival, before the body is read, so ordering checks see when the request started.
    const arrivedAt = Date.now();
    try {
      let text = '';
      for await (const chunk of req) text += chunk;
      if (req.url.includes('count_tokens')) {
        res.setHeader('Content-Type', 'application/json'); res.end('{"input_tokens":100}'); return;
      }
      if (!req.url.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
      const body = JSON.parse(text);
      const agentBatch = nextAgentBatch && body.tools?.some(tool => tool.name === 'Agent');
      if (agentBatch) nextAgentBatch = false;
      const shellTool = body.tools?.find(tool => tool.name === 'Bash' || tool.name === 'PowerShell');
      const backgroundShell = nextBackgroundShell && shellTool;
      if (backgroundShell) nextBackgroundShell = false;
      const deliveredNotificationStep = notificationStep && shellTool ? notificationStep-- : 0;
      const userTexts = (body.messages ?? []).filter(message => message?.role === 'user').flatMap(userMessageTexts);
      const compaction = isCompactionPrompt(body.messages);
      const id = ++count, mode = ttl;
      // Keep test diagnostics metadata-only, even though all inputs are synthetic.
      const entry = { id, ttl: mode, answered: false, cancelled: false, at: arrivedAt,
        texts: userTexts.map(text => String(text).slice(0, 4000)) };
      requests.push(entry);
      res.on('close', () => { entry.closedAt = Date.now(); if (!entry.answered) entry.cancelled = true; });
      if (nextGate) {
        const gate = nextGate; nextGate = null;
        gate.requestId = id; gate.arrived(id);
        await gate.wait; held.delete(gate);
      }
      if (res.destroyed) return;
      entry.answered = true;
      const five = mode === '5m' ? 10 : mode === 'mixed' ? 5 : 0;
      const hour = mode === '1h' ? 10 : mode === 'mixed' ? 5 : 0;
      const usage = { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 499_890,
        cache_creation_input_tokens: five + hour,
        ...(mode === 'missing' ? {} : { cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour } }) };
      const plainReply = `SIMULATION_REPLY_${id}: synthetic summary; no tools or files changed.`;
      const replyText = compaction
        ? `<analysis>Synthetic compaction analysis ${id}.</analysis>\n<summary>${plainReply}</summary>`
        : plainReply;
      const events = [
        { type: 'message_start', message: { id: `msg_${id}`, type: 'message', role: 'assistant',
          model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: replyText } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 18 } },
        { type: 'message_stop' },
      ];
      if (agentBatch) {
        const blocks = [0, 1].flatMap(index => [
          { type: 'content_block_start', index, content_block: {
            type: 'tool_use', id: `simulation_agent_${id}_${index}`, name: 'Agent', input: {},
          } },
          { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify({
            subagent_type: 'Explore', run_in_background: true, description: 'Synthetic activity check',
            prompt: 'Reply briefly without tools or reading files.',
          }) } },
          { type: 'content_block_stop', index },
        ]);
        events.splice(1, 3, ...blocks);
        events.find(event => event.type === 'message_delta').delta.stop_reason = 'tool_use';
      }
      if (backgroundShell) {
        events.splice(1, 3,
          { type: 'content_block_start', index: 0, content_block: {
            type: 'tool_use', id: `simulation_background_${id}`, name: shellTool.name, input: {},
          } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({
            command: 'sleep 20', description: 'Synthetic background shell for compaction',
            run_in_background: true,
          }) } },
          { type: 'content_block_stop', index: 0 });
        events.find(event => event.type === 'message_delta').delta.stop_reason = 'tool_use';
      }
      if (deliveredNotificationStep) {
        const background = deliveredNotificationStep === 2;
        const input = { command: `node -e "setTimeout(() => {}, ${background ? 1500 : 4000})"`,
          description: background ? 'Synthetic background notification' : 'Wait for synthetic notification',
          ...(background ? { run_in_background: true } : {}) };
        events.splice(1, 3,
          { type: 'content_block_start', index: 0, content_block: {
            type: 'tool_use', id: `simulation_notification_${id}`, name: shellTool.name, input: {},
          } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
          { type: 'content_block_stop', index: 0 });
        events.find(event => event.type === 'message_delta').delta.stop_reason = 'tool_use';
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    } catch (error) {
      // The requester gets the failure, and so does the run, when the model closes.
      failures.push(error);
      res.writeHead(500).end(String(error));
    }
  });
  const close = async () => {
    for (const gate of held) gate.release();
    server.closeAllConnections();
    if (server.listening) await new Promise((done, failed) => { server.close(error => (error ? failed(error) : done())); });
    if (failures.length > 0) throw failureOf(failures.splice(0));
  };
  scope?.defer(close);
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return {
    url: `http://127.0.0.1:${server.address().port}`, requests,
    get count() { return count; },
    setTtl(value) { ttl = value; },
    notifyAgentsNext() { nextAgentBatch = true; },
    notifyDuringTurnNext() { notificationStep = 2; },
    backgroundShellNext() { nextBackgroundShell = true; },
    holdNext() {
      if (nextGate) throw new Error('A request gate is already armed');
      let arrived, release;
      const gate = { arrival: new Promise(resolve => { arrived = resolve; }),
        wait: new Promise(resolve => { release = resolve; }), release, arrived, requestId: null };
      held.add(gate); nextGate = gate; return gate;
    },
    close,
  };
}
