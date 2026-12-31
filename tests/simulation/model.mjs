import { createServer } from 'node:http';
import { finished } from 'node:stream/promises';
import { EndedHolding, gate } from '../support/gate.ts';
import { SECOND_MS } from '../../shared/units.ts';
import { MissingDependency, listenLoopback } from './scope.mjs';

// How long the synthetic background shell sleeps: it outlives a compaction, so
// its completion notification is delivered after it.
const BACKGROUND_SHELL_MS = 20 * SECOND_MS;
// How long the synthetic background-notification tool call waits before its
// command ends and notifies the session.
const BACKGROUND_NOTIFICATION_MS = 1500;
// How long the synthetic foreground command waits, so the background
// notification arrives while this call is still running.
const NOTIFICATION_WAIT_MS = 4 * SECOND_MS;

// A hold was asked for while another one was still armed.
export class HoldAlreadyArmed extends Error {
  name = 'HoldAlreadyArmed';

  constructor() {
    super('A request hold is already armed');
  }
}

// The model was closed while a request was held: the request ends unanswered.
export class ModelClosed extends Error {
  name = 'ModelClosed';

  constructor() {
    super('The synthetic model was closed');
  }
}

// A request failed inside the model: `request` is its entry id, or `r<seq>`
// (its arrival number) when it failed before it had an entry.
export class ModelRequestFailed extends Error {
  name = 'ModelRequestFailed';

  constructor(request, cause) {
    super(`Synthetic model request ${request} failed`, { cause });
    this.request = request;
  }
}

// The typed body of a 500: a failure of the synthetic model, named apart
// from one of the plugin or the provider so a check can attribute it.
const errorBody = message => JSON.stringify({ type: 'error', error: { type: 'simulation_model_failure', message } });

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
//
// `owner` is the run (tests/simulation/scope.mjs) or a unit test's cleanup
// scope (tests/support/scope.ts): the model registers its close with it before
// it listens, and every request's handling is a work tracked by it, so a
// failure no client received is noted, and a handler still running at the end
// is named. `clock` is the run's harness clock, which stamps each request.
//
// A held request (Table C of the run's design): `holdNext()` arms a hold the
// next request takes once its body parsed; that request waits until
// `release()`. `requestId` is its entry id once taken, and `reached` resolves
// then (it never rejects). close() and the owner's end end a held request
// unanswered, and after either no request is answered.
export async function startModel({ owner, clock, ports } = {}) {
  if (!clock) throw new MissingDependency('startModel', 'clock', "the run's clock");
  if (!owner) throw new MissingDependency('startModel', 'owner', 'the owner of its work');
  if (!ports) throw new MissingDependency('startModel', 'ports', "the run's ports");
  let ttl = '1h', armed = null, nextAgentBatch = false, nextBackgroundShell = false, notificationStep = 0, count = 0, seq = 0;
  // Set by close() and by the owner's end: no request is answered after it.
  let ended = false;
  owner.hold(() => { ended = true; });
  // The holds a request has taken and still waits on.
  const taken = new Set();
  const requests = [];
  // One request: what fails before it has an entry is named by its arrival.
  async function handle(req, res, arrival) {
    // Stamped on arrival, before the body is read, so ordering checks see when the request started.
    const arrivedAt = clock.wallNow();
    let entry = null;
    const fail = error => {
      if (entry) entry.failed = true;
      if (!res.headersSent && !res.destroyed) res.writeHead(500, { 'Content-Type': 'application/json' }).end(errorBody(String(error)));
      return new ModelRequestFailed(entry?.id ?? `r${arrival}`, error);
    };
    try {
      let text = '';
      for await (const chunk of req) text += chunk;
      if (ended) { res.destroy(); return; }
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
      entry = { id, ttl: mode, answered: false, cancelled: false, at: arrivedAt,
        texts: userTexts.map(text => String(text).slice(0, 4000)) };
      for (const account of ['a', 'b'])
        if (req.headers['x-api-key'] === 'synthetic-loopback-' + account) {
          entry.account = account;
          entry.compaction = compaction;
        }
      requests.push(entry);
      const made = entry;
      // A response that closed before it was written whole was cancelled.
      res.on('close', () => { made.closedAt = clock.wallNow(); if (!res.writableFinished) made.cancelled = true; });
      if (armed) {
        const hold = armed;
        armed = null;
        hold.requestId = id;
        taken.add(hold);
        try {
          await hold.step.pass();
        } catch (error) {
          // Closed, or the owner ended: the request ends unanswered.
          if (error instanceof ModelClosed || error instanceof EndedHolding) { res.destroy(); return; }
          throw error;
        } finally {
          taken.delete(hold);
        }
      }
      if (ended) { res.destroy(); return; }
      if (res.destroyed) return;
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
            command: `sleep ${BACKGROUND_SHELL_MS / SECOND_MS}`, description: 'Synthetic background shell for compaction',
            run_in_background: true,
          }) } },
          { type: 'content_block_stop', index: 0 });
        events.find(event => event.type === 'message_delta').delta.stop_reason = 'tool_use';
      }
      if (deliveredNotificationStep) {
        const background = deliveredNotificationStep === 2;
        const input = { command: `node -e "setTimeout(() => {}, ${background ? BACKGROUND_NOTIFICATION_MS : NOTIFICATION_WAIT_MS})"`,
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
      try {
        await finished(res);
      } catch (error) {
        // The client went away while the answer was written: it is cancelled
        // (its close stamps that), as one that left before the write is.
        if (error.code === 'ERR_STREAM_PREMATURE_CLOSE') return;
        throw error;
      }
      entry.answered = true;
    } catch (error) {
      throw fail(error);
    }
  }
  const server = createServer((req, res) => {
    const arrival = ++seq;
    owner.track(`model request r${arrival}`, () => handle(req, res, arrival));
  });
  let closing = null;
  const close = () => {
    closing ??= (async () => {
      ended = true;
      armed = null;
      for (const hold of taken) hold.step.fail(new ModelClosed());
      server.closeAllConnections();
      if (server.listening) await new Promise((done, failed) => { server.close(error => (error ? failed(error) : done())); });
    })();
    return closing;
  };
  owner.defer(close);
  let port;
  try {
    port = await listenLoopback(ports, server, 'synthetic model');
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    url: `http://127.0.0.1:${port}`, requests,
    get count() { return count; },
    setTtl(value) { ttl = value; },
    notifyAgentsNext() { nextAgentBatch = true; },
    notifyDuringTurnNext() { notificationStep = 2; },
    backgroundShellNext() { nextBackgroundShell = true; },
    holdNext() {
      if (armed) throw new HoldAlreadyArmed();
      const hold = { step: gate(owner), requestId: null };
      armed = hold;
      return {
        get requestId() { return hold.requestId; },
        reached: hold.step.reached,
        // Once only; after close() or the owner's end it does nothing.
        release: () => { hold.step.release(); },
      };
    },
    close,
  };
}
