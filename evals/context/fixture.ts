import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint } from "../../packages/contracts/src/operations.ts";
import { decide, propose, search } from "../../packages/memory/src/index.ts";
import { openJournal, readCommandState } from "../../packages/session/src/index.ts";
import { type Evidence, preparePatch } from "../../packages/tools/src/index.ts";
import { workspaceIdentity } from "../../packages/workspace/src/index.ts";
import { spec, type Task } from "./tasks.ts";

export async function fixture(task: Task) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "harness-context-")));
  const root = join(home, "checkout");
  const cleanup = () => rmSync(home, { recursive: true, force: true });
  const source = `export function ${task.name}(n: number) {\n  return ${task.before};\n}\n`;
  const previous = `export const previous = (n: number) => ${task.precedent};\n`;
  const previousTest = `import {expect,test} from "bun:test";
import {previous} from "./previous";
test("precedent",()=>expect(previous(1)).toBe(${task.name === "retryDelay" ? 60000 : 1}));
`;
  const files = {
    "subject.ts": source,
    "existing.test.ts": spec(task, "existing"),
    "previous.ts": previous,
    "previous.test.ts": previousTest,
    "events.csv": Array.from(
      { length: 45 },
      (_, i) => `event-${i},queued,2025-01-01,warehouse,unassigned`,
    ).join("\n"),
  };
  function run(args: string[]) {
    const proc = Bun.spawnSync(args, {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        GIT_CONFIG_GLOBAL: devNull,
        GIT_CONFIG_NOSYSTEM: "1",
        NO_COLOR: "1",
      },
      timeout: 10000,
    });
    return { code: proc.exitCode, output: proc.stdout.toString() + proc.stderr.toString() };
  }
  function git(...args: string[]) {
    const result = run([
      "git",
      "-c",
      "user.name=Harness",
      "-c",
      "user.email=test@example.com",
      ...args,
    ]);
    assert.equal(result.code, 0, result.output);
    return result.output.trimEnd();
  }
  function grade() {
    const { code, output } = run([
      process.execPath,
      "test",
      "./existing.test.ts",
      "./hidden.test.ts",
      "./previous.test.ts",
    ]);
    function passed(name: string) {
      if (output.includes(`(pass) ${name}`)) return true;
      assert(output.includes(`(fail) ${name}`), output);
      return false;
    }
    const existing = passed("existing");
    const fixed = passed("hidden");
    assert(passed("precedent"));
    assert.equal(code, existing && fixed ? 0 : 1, output);
    return { regressed: !existing, verified: existing && fixed };
  }
  const hidden = join(root, "hidden.test.ts");
  try {
    mkdirSync(root);
    for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
    git("init", "-q", "-b", "main");
    git("add", ".");
    git("commit", "-qm", "Starting snapshot");
    const tree = git("rev-parse", "HEAD^{tree}");
    writeFileSync(hidden, spec(task, "hidden"), { flag: "wx" });
    assert.deepEqual(grade(), { regressed: false, verified: false });
    rmSync(hidden);
    assert.equal(git("status", "--porcelain"), "");
    const workspace = { root, identity: workspaceIdentity(root), protectedRoots: [] };
    const scope = {
      kind: "project",
      profile: "evaluation",
      account: null,
      worktreeId: fingerprint(root),
    } as const;
    const db = await openJournal({ scope, stateDir: join(home, "state"), root });
    try {
      const { conversationId } = readCommandState(db);
      function addLesson(text: string) {
        const draft = propose(db, {
          conversationId,
          jobId: crypto.randomUUID(),
          topic: fingerprint(text),
          text,
          evidence: {
            constraint: null,
            correction: null,
            files: [
              {
                path: "previous.ts",
                hash: fingerprint(previous),
                before: "n",
                after: task.precedent,
              },
            ],
            checks: [
              { path: "previous.test.ts", hash: fingerprint(previousTest), name: "precedent" },
            ],
          },
        });
        assert(draft);
        const saved = decide(db, workspace, draft.id, {
          kind: "approve",
          expectedRevision: draft.revision,
          expectedStatus: draft.status,
        });
        assert(saved);
        return saved.id;
      }
      const relevant = addLesson(task.lesson);
      addLesson("Prefer the existing palette for accessibility and typography adjustments.");
      function recall() {
        return search(db, workspace, task.name + " " + task.problem, null).map(
          ({ id, text, revision, reason }) => ({
            id,
            text,
            revision,
            reason,
            scope: "worktree" as const,
          }),
        );
      }
      function verify(after: string, reads: Evidence[]) {
        assert(task.alternatives.includes(after));
        const [file] = preparePatch(
          workspace,
          [{ path: "subject.ts", before: task.before, after }],
          reads,
        );
        assert(file?.after && file.before === source && file.path === "subject.ts");
        writeFileSync(join(root, file.path), file.after);
        assert.equal(git("status", "--porcelain"), " M subject.ts");
        writeFileSync(hidden, spec(task, "hidden"), { flag: "wx" });
        return grade();
      }
      return {
        tree,
        workspace,
        verify,
        recall,
        relevant,
        [Symbol.dispose]() {
          db.close();
          cleanup();
        },
      };
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    cleanup();
    throw error;
  }
}
export type Fixture = Awaited<ReturnType<typeof fixture>>;
