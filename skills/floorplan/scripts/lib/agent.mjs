// Which coding agent is running the skill: Claude Code, Codex, Cursor or Grok. The map records it, so its
// Ask bar and "Fix with …" prompts name the right one, and serve.mjs answers through the same backend.
// --agent <name> (or FLOORPLAN_AGENT) decides; otherwise each agent is recognised by the variables it sets
// for every command it runs, and anything else is taken to be Claude Code. Adding an agent is an entry here.
// "none" is for maps made without an agent session (in CI, in scripts, from your own tooling): the map then
// names no agent in its prompts. Unattended mode (FLOORPLAN_UNATTENDED=1) implies it unless one is named.
// Grok's host session has no stable variable this repo can rely on; pass --agent grok (or FLOORPLAN_AGENT=grok)
// when a Grok session doesn't set GROK_AGENT / GROK_SESSION_ID / XAI_AGENT. XAI_API_KEY is not used here:
// a key in the environment is not the same thing as Grok being the agent that is building the map.
import { isUnattended } from './common.mjs';

const DETECT = {
  claude: () => false, // the default
  codex: (env) => !!(env.CODEX_THREAD_ID || env.CODEX_SESSION_ID),
  cursor: (env) => !!(env.CURSOR_AGENT || env.CURSOR_SESSION_ID || env.CURSOR_CONVERSATION_ID),
  grok: (env) => !!(env.GROK_AGENT || env.GROK_SESSION_ID || env.XAI_AGENT),
  none: () => false, // only when asked for, or in unattended mode
};
export const AGENTS = Object.keys(DETECT);

export function detectAgent(args = {}, env = process.env) {
  const v = String(args.agent || env.FLOORPLAN_AGENT || '').toLowerCase();
  if (AGENTS.includes(v)) return v;
  if (isUnattended(env)) return 'none';
  return AGENTS.find((a) => DETECT[a](env)) || 'claude';
}

const CLI_NAMES = { claude: 'the Claude Code CLI', codex: 'Codex', cursor: 'the Cursor CLI', grok: 'Grok' };
const ENGINE_MARK = { claude: /claude/i, codex: /codex/i, cursor: /cursor/i, grok: /grok/i };
/**
 * What the program answering the map's questions is called, for open.mjs: its usual name, or, when its
 * --version names another program (a wrapper installed under the same command, `devin 3000.11.238` answering
 * to `claude`), that program, so the label never claims Claude Code, Codex, Cursor or Grok for something else.
 */
export function cliLabel(engine, version = '') {
  const usual = CLI_NAMES[engine] || CLI_NAMES.claude;
  const v = String(version || '').trim();
  const named = /^([A-Za-z][\w.-]{0,40})\s+v?\d/.exec(v)?.[1];
  const mark = ENGINE_MARK[engine] || new RegExp(String(engine || 'claude'), 'i');
  if (!named || mark.test(v)) return usual;
  return `${named}, found as the ${engine || 'claude'} command`;
}
