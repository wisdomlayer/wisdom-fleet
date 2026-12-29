// The fleet's MCP tools, by role. Kept free of other imports: the MCP bridge loads it in every seat.
//
// A worker gets ask_human, remember and report, and read_intent and read_session for earlier work. The lead gets the tools to run the fleet:
// it is the only agent that can start, stop or message workers, so workers never talk to
// each other directly.

export const ASK_HUMAN = {
  name: "ask_human",
  description:
    "Ask a question and wait for the answer. Use it when you are blocked on a decision. The fleet's lead " +
    "answers it, or asks the developer for you. Other agents keep running while you wait.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "The question, standing on its own." },
      options: { type: "array", items: { type: "string" }, description: "Optional suggested answers." },
    },
    required: ["question"],
  },
};

export const REMEMBER = {
  name: "remember",
  description:
    "Save one fact about this project that you had to find out and a later worker would need: a command that only works a " +
    "certain way, a misleading error, a trap. Every agent reads it from then on, and the fleet records which session it " +
    "came from. Not for progress, opinions, secrets, or what the README or your instructions already say.",
  inputSchema: {
    type: "object",
    properties: { fact: { type: "string", description: "The fact in one or two sentences, standing on its own." } },
    required: ["fact"],
  },
};

export const REPORT = {
  name: "report",
  description:
    "Report your result when you believe the task is finished. List every acceptance criterion with " +
    "your honest status. The fleet checks your report against the recorded evidence, so do not claim " +
    "a criterion is done unless you did it, and say which checks you ran after your last edit.",
  inputSchema: {
    type: "object",
    properties: {
      summary: { type: "string" },
      criteria: {
        type: "array",
        items: {
          type: "object",
          properties: {
            criterion: { type: "string" },
            status: { type: "string", enum: ["done", "partial", "not_done"] },
            evidence: { type: "string", description: "Files, commands or results that show it." },
          },
          required: ["criterion", "status"],
        },
      },
      checks_run: { type: "array", items: { type: "string" }, description: "Commands you ran to check the work." },
    },
    required: ["summary", "criteria"],
  },
};

export const READ_INTENT = {
  name: "read_intent",
  description:
    "What an earlier session of this fleet was about, before you open it: its goal, outcome, which turns to read or skip, and " +
    "what is still open, with turn positions. Without session: the list of sessions that have one. It is a summary by a small " +
    "model, not evidence.",
  inputSchema: {
    type: "object",
    properties: { session: { type: "string", description: 'A session id (its first 8 or more characters), a task id for its latest session, or "lead".' } },
  },
};

const READ_SESSION = {
  name: "read_session",
  description:
    "Read an earlier session in full. Works only for sessions the lead gave you for this task (and your own). " +
    'Without position: its turns. With position: one turn ("t3") or one call ("t3/c2").',
  inputSchema: { type: "object", properties: { session: { type: "string" }, position: { type: "string" } }, required: ["session"] },
};

const task = { type: "string", description: "Task id (or its first characters)." };

const sessions = {
  type: "array",
  items: { type: "string" },
  description: "Earlier sessions this worker may read in full (session or task ids). It can read every intent without this; give one only when the intent is not enough.",
};
const cited = { type: "object", properties: { text: { type: "string" }, turns: { type: "array", items: { type: "string" } } }, required: ["text", "turns"] };

export const LEAD_TOOLS = [
  READ_INTENT,
  {
    name: "write_intent",
    description:
      "Write a session's intent now instead of waiting for it to go quiet. With goal, outcome, read, skip or open: correct those " +
      'parts of the existing intent, after you checked the turns. Each point is {text, turns: ["t3", "t3/c2", "t5-t9"]}.',
    inputSchema: {
      type: "object",
      properties: {
        session: READ_INTENT.inputSchema.properties.session,
        goal: cited,
        outcome: cited,
        read: { type: "array", items: cited },
        skip: { type: "array", items: cited },
        open: { type: "array", items: cited },
      },
      required: ["session"],
    },
  },
  {
    name: "fleet_status",
    description: "The whole fleet now: every task with its harness, state, last activity, open requests, report and check verdicts, and landing candidates.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_task",
    description:
      "Create a task for a new worker. It starts in its own git worktree when a slot is free. One clear outcome per task, " +
      "with acceptance criteria that can be checked. harness: claude, codex or pi (default: the fleet's default).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What the worker should do, standing on its own: the worker sees nothing else." },
        title: { type: "string" },
        criteria: { type: "array", items: { type: "string" }, description: "Acceptance criteria, each checkable." },
        harness: { type: "string", enum: ["claude", "codex", "pi"] },
        model: { type: "string", description: "Optional model for this worker." },
        persona: {
          type: "string",
          description: "The factory persona this worker takes (see the roster in your instructions or fleet_status). It sets the worker's role guidance, skills, harness, model and standing criteria; harness and model given here override it.",
        },
        sessions,
        start: { type: "boolean", description: "false holds the task until control_task start. Default true." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "control_task",
    description:
      "Start, stop, resume or retry a worker. stop ends its agent and keeps its worktree. retry starts a new attempt in the same " +
      "worktree; retry_fresh starts from the task's base commit in a new one. archive hides a task and deletes nothing.",
    inputSchema: {
      type: "object",
      properties: { task, action: { type: "string", enum: ["start", "stop", "resume", "retry", "retry_fresh", "archive"] } },
      required: ["task", "action"],
    },
  },
  {
    name: "message_worker",
    description: "Send a message to a worker. It is saved, then runs the worker's next turn (resuming its session) once the worker is idle and a slot is free. Say where facts come from (task id and turn).",
    inputSchema: { type: "object", properties: { task, text: { type: "string" }, sessions }, required: ["task", "text"] },
  },
  {
    name: "read_worker",
    description:
      "Read a worker's recorded session from Wisdom. Without position: the session's shape and every turn (inputs, tool calls, " +
      "failures, changed files). With position: one turn in full (\"t3\"), one call (\"t3/c2\") or a subagent (\"a1\").",
    inputSchema: { type: "object", properties: { task, position: { type: "string" } }, required: ["task"] },
  },
  {
    name: "worker_result",
    description:
      "A worker's report and the fleet's checks of it against the recording: did tests run after the last edit, does each " +
      "claimed criterion match the evidence, which files changed, later instructions it may have missed.",
    inputSchema: { type: "object", properties: { task, verify: { type: "boolean", description: "Run the checks again first." } }, required: ["task"] },
  },
  {
    name: "worker_diff",
    description: "The worker's full diff against its task's base commit, new files included (truncated when long).",
    inputSchema: { type: "object", properties: { task }, required: ["task"] },
  },
  {
    name: "answer_worker",
    description:
      "Answer a worker's open request by its id (from a notice or fleet_status). A question takes answer. A permission request " +
      "takes allow (true or false): the developer's own decision, which you asked them for, unless they let you decide permissions (leadAnswersPermissions on).",
    inputSchema: {
      type: "object",
      properties: { request: { type: "string" }, answer: { type: "string" }, allow: { type: "boolean" }, message: { type: "string", description: "Why, for a denial." } },
      required: ["request"],
    },
  },
  {
    name: "prepare_landing",
    description:
      "Combine finished tasks on a candidate branch and run the check on that exact commit. Nothing reaches the target branch: " +
      "the developer approves the candidate. Returns the candidate's state and the check's result.",
    inputSchema: {
      type: "object",
      properties: { tasks: { type: "array", items: task }, check: { type: "string", description: "Check command; default: the fleet's." } },
      required: ["tasks"],
    },
  },
  {
    name: "worker_persona",
    description:
      "What shapes a worker's decisions: the instructions, memory, skills, settings, hooks and MCP servers its harness loaded, " +
      "what the fleet added at launch, and what changed since (for example memory it wrote).",
    inputSchema: { type: "object", properties: { task }, required: ["task"] },
  },
  {
    name: "list_sessions",
    description:
      "Every recorded session with what keeps it: a policy, memory or skill that cites it, landed work, an unfinished task, recent use. " +
      "Those nothing keeps can be purged, by the developer only (fleet purge): you may suggest it.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "my_turns",
    description: "The turns of your own session with what was said in each (t1, t2, …), as Wisdom recorded them. Use it to find the turns to cite in save_policy.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "save_policy",
    description:
      "Save a standing decision of the developer in .fleet/policies.md, so every agent follows it and you don't ask again. " +
      "Only what the developer decided, never your own idea. Cite every turn of your session where it was discussed.",
    inputSchema: {
      type: "object",
      properties: {
        rule: { type: "string", description: "The rule in one or two sentences, standing on its own." },
        why: { type: "string", description: "The developer's reason, if they gave one." },
        turns: { type: "array", items: { type: "string" }, description: 'Every turn of the discussion, from the question to the decision: ["t12", "t13", "t17"].' },
        replaces: { type: "string", description: "When the developer changed their mind: the text of the policy this one replaces. Its earlier sources are kept." },
      },
      required: ["rule", "turns"],
    },
  },
  {
    name: "forget",
    description: "Remove a policy or a memory: a policy only when the developer says so, a memory when it is wrong or out of date.",
    inputSchema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["policy", "memory"] }, text: { type: "string", description: "Its text, or enough of it to match only one." } },
      required: ["kind", "text"],
    },
  },
  { ...ASK_HUMAN, description: "Ask the developer a question and wait for their answer (they answer on the board). You can also just ask in your reply." },
];

export const WORKER_TOOLS = [ASK_HUMAN, READ_INTENT, READ_SESSION, REMEMBER, REPORT];

export function toolsFor(role: string) {
  return role === "lead" ? LEAD_TOOLS : WORKER_TOOLS;
}
