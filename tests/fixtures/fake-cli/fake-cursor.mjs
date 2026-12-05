// Stands in for the Cursor CLI (`agent` / `cursor-agent`) in tests. Records the argv it was given and
// prints stream-json events: a read, then a JSON answer. --version names Cursor so discovery can tell
// this program from some other `agent` on PATH.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) { console.log('Cursor Agent 1.0.0'); process.exit(0); }
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const log = process.env.FAKE_LOG;
  if (log) fs.appendFileSync(log, JSON.stringify({ args, input }) + '\n');
  const out = (ev) => console.log(JSON.stringify(ev));
  if (args.includes('--force') || args.includes('--yolo')) {
    out({ type: 'result', subtype: 'error', is_error: true, result: 'refusing a run that can edit files' });
    return;
  }
  out({ type: 'system', subtype: 'init', session_id: 'cursor-session' });
  out({ type: 'tool_call', subtype: 'started', tool_call: { readToolCall: { args: { path: 'shop-api/routes/orders.js' } } } });
  out({
    type: 'result', subtype: 'success', session_id: 'cursor-session',
    result: JSON.stringify({
      title: 'Refunds',
      answer: 'Refunds go through [[f:shop-api/routes/orders.js]].',
      items: [{ id: 'f:shop-api/routes/orders.js', note: 'Holds the refund endpoint.' }],
    }),
  });
});
