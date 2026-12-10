const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const { compileFunction } = require('node:vm');

const root = path.resolve(__dirname, '..');

// Only the VS Code API and the home and temp folders are replaced. Project modules and the
// filesystem are real.
function loadAgents(vscode, home) {
  const fakeOs = { ...os, homedir: () => home, tmpdir: () => home };
  const modules = new Map();
  const load = (file) => {
    if (modules.has(file)) return modules.get(file).exports;
    const module = { exports: {} };
    modules.set(file, module);
    const actualRequire = createRequire(file);
    const requireModule = (id) => {
      if (id === 'vscode') return vscode;
      if (id === 'os') return fakeOs;
      if (id.startsWith('./')) return load(path.join(root, `${id}.js`));
      return actualRequire(id);
    };
    const params = ['require', 'module', 'exports', '__filename', '__dirname'];
    compileFunction(fs.readFileSync(file, 'utf8'), params, { filename: file })(
      requireModule, module, module.exports, file, path.dirname(file),
    );
    return module.exports;
  };
  return load(path.join(root, 'agents.js'));
}

const minutesAgo = (minutes) => new Date(Date.now() - minutes * 60 * 1000).toISOString();

function writeLines(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n');
}

/** A Claude Code session whose one turn, asked with `prompt`, finished five minutes ago. */
function claudeSession(home, cwd, { id, prompt, entrypoint }) {
  writeLines(path.join(home, '.claude', 'projects', cwd.replace(/\W/g, '-'), `${id}.jsonl`), [
    { type: 'user', cwd, entrypoint, timestamp: minutesAgo(6), message: { role: 'user', content: prompt } },
    {
      type: 'assistant',
      cwd,
      entrypoint,
      timestamp: minutesAgo(5),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' },
    },
  ]);
}

/** A Codex session whose one turn, asked with `prompt`, finished five minutes ago. */
function codexSession(home, cwd, { id, prompt, originator }) {
  writeLines(path.join(home, '.codex', 'sessions', '2026', '12', '10', `rollout-2026-12-10T10-00-00-${id}.jsonl`), [
    { timestamp: minutesAgo(6), type: 'session_meta', payload: { id, cwd, originator } },
    {
      timestamp: minutesAgo(6),
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
    },
    { timestamp: minutesAgo(5), type: 'event_msg', payload: { type: 'task_complete' } },
  ]);
}

/**
 * Conversations in a temporary home folder, watched from a focused window with their project
 * open, where a finished turn shows as a VS Code notification. `notifications` is what Warp's
 * `Notifications` setting holds.
 */
function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'panelwarp-agents-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'project');
  const shown = [];
  const vscode = {
    workspace: { workspaceFolders: [{ uri: { fsPath: cwd } }] },
    window: {
      state: { focused: true },
      tabGroups: { all: [] },
      showInformationMessage: async (message) => {
        shown.push(message);
      },
    },
  };
  const { AgentConversations } = loadAgents(vscode, home);
  // Every finished turn counts as unseen (tracking started long before them)
  const state = new Map([['warp.agentsSeenSince', 1]]);
  const globalState = { get: (key) => state.get(key), update: async (key, value) => state.set(key, value) };
  const logged = [];
  const log = { appendLine: (line) => logged.push(line) };
  const result = { home, cwd, shown, logged, notifications: undefined };
  result.agents = new AgentConversations(globalState, log, null, () => ({}), () => result.notifications);
  return result;
}

test("finished turns of conversations you run are announced, and ones an app runs for you aren't", (t) => {
  const { home, cwd, shown, agents } = fixture(t);
  claudeSession(home, cwd, { id: 'a1', prompt: 'Fix the build', entrypoint: 'cli' });
  claudeSession(home, cwd, { id: 'a2', prompt: 'Rename the tabs', entrypoint: 'claude-vscode' });
  claudeSession(home, cwd, { id: 'a3', prompt: 'Run in T3 Code', entrypoint: 't3-code' });
  claudeSession(home, cwd, { id: 'a4', prompt: 'Run from a script', entrypoint: 'sdk-ts' });
  claudeSession(home, cwd, { id: 'a5', prompt: 'Run in an older Claude Code' });
  codexSession(home, cwd, { id: '019b0000-0000-7000-8000-000000000001', prompt: 'Add tests', originator: 'codex-tui' });
  codexSession(home, cwd, { id: '019b0000-0000-7000-8000-000000000002', prompt: 'Run in T3', originator: 'T3 Code' });
  codexSession(home, cwd, { id: '019b0000-0000-7000-8000-000000000003', prompt: 'Run in an older Codex' });

  agents.announceFinished(new Map());

  assert.deepEqual(shown.sort(), [
    'Add tests — Codex finished',
    'Fix the build — Claude Code finished',
    'Rename the tabs — Claude Code finished',
    'Run in an older Claude Code — Claude Code finished',
    'Run in an older Codex — Codex finished',
  ]);
});

test("finished turns follow Warp's notification settings", async (t) => {
  // Each setting and whether a finished turn is announced with it
  const cases = [
    [{ mode: 'Enabled', is_agent_task_completed_enabled: false }, false],
    [{ mode: 'Disabled', is_agent_task_completed_enabled: true }, false],
    [{ mode: 'Enabled', is_agent_task_completed_enabled: true }, true],
    // Before notifications are turned on, or after their banner was closed
    [{ mode: 'Unset', is_agent_task_completed_enabled: true }, true],
    [{ mode: 'Dismissed', is_agent_task_completed_enabled: true }, true],
    [undefined, true],
  ];
  for (const [notifications, isAnnounced] of cases) {
    await t.test(JSON.stringify(notifications) ?? 'no setting', (t) => {
      const watched = fixture(t);
      claudeSession(watched.home, watched.cwd, { id: 'a1', prompt: 'Fix the build', entrypoint: 'cli' });
      watched.notifications = notifications;

      watched.agents.announceFinished(new Map());

      assert.deepEqual(watched.shown, isAnnounced ? ['Fix the build — Claude Code finished'] : []);
      assert.deepEqual(watched.logged, isAnnounced ? ['agents: claude:a1 finished; notifying'] : []);
    });
  }
});

test("a turn that finished while agent notifications were off isn't announced once they're on", (t) => {
  const watched = fixture(t);
  claudeSession(watched.home, watched.cwd, { id: 'a1', prompt: 'Fix the build', entrypoint: 'cli' });
  const announced = new Map();

  watched.notifications = { mode: 'Enabled', is_agent_task_completed_enabled: false };
  watched.agents.announceFinished(announced);
  watched.notifications = { mode: 'Enabled', is_agent_task_completed_enabled: true };
  claudeSession(watched.home, watched.cwd, { id: 'a2', prompt: 'Rename the tabs', entrypoint: 'cli' });
  watched.agents.announceFinished(announced);

  assert.deepEqual(watched.shown, ['Rename the tabs — Claude Code finished']);
});
