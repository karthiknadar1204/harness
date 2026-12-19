# Steer with principle names

pstack ships 24 principles as individual skills. `/poteto-mode` reads their index at the start of every multi-step task, applies the ones the task triggers, and names each applied principle in its reply along with the decision it changed.

You don't invoke principles. You use their names to steer. Each name points at a complete rule the agent has already read, so one phrase redirects the work more precisely than a paragraph of instructions.

## Steering in practice

Say the agent is about to bolt a new adapter onto three existing ones:

```text
use subtract before you add. delete the obsolete adapters first, then design what's left.
```

Say it claims success because the build passed:

```text
apply prove it works. run the real import flow and show me the written records.
```

Say two parallel attempts are about to write to the same branch:

```text
separate before serializing shared state. give each attempt its own worktree, no locks.
```

Each phrase lands because the rule behind it is specific. The agent still has to say, in its reply, which decision the rule changed. A principle citation with no decision behind it means the agent named the rule without applying it.

## The 24, briefly

The core principles decide how much to build and when to rethink the design:

- [Laziness Protocol](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-laziness-protocol/SKILL.md) prefers deletion and the smallest change that solves the problem.
- [Foundational Thinking](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-foundational-thinking/SKILL.md) chooses the core data structures before writing logic.
- [Redesign from First Principles](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-redesign-from-first-principles/SKILL.md) integrates a new requirement as if it had been there from day one.
- [Attack the Premise](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-attack-the-premise/SKILL.md) writes down the premise that two or more failed fixes shared and tests it directly before the next fix.
- [Subtract Before You Add](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-subtract-before-you-add/SKILL.md) removes dead weight before building on top of it.
- [Minimize Reader Load](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-minimize-reader-load/SKILL.md) collapses layers and hidden state a reader must hold in their head.
- [Outcome-Oriented Execution](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-outcome-oriented-execution/SKILL.md) converges rewrites on the target design instead of preserving throwaway compatibility states.
- [Experience First](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-experience-first/SKILL.md) chooses the user's result over implementation convenience.
- [Exhaust the Design Space](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-exhaust-the-design-space/SKILL.md) builds two or three competing prototypes when there's no precedent.
- [Build the Lever](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-build-the-lever/SKILL.md) builds the script that does or proves the work, so a reviewer can rerun it. When an agent keeps doing the same thing by hand, have it write the tool or skill it wishes it had. If a script can do a step the same way every time, use the script, and save agents for the judgment calls.

The architecture principles decide where state, validation, and compatibility live:

- [Model the Domain](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-model-the-domain/SKILL.md) encodes repeated rules in one structure, not scattered conditionals.
- [Boundary Discipline](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-boundary-discipline/SKILL.md) validates at the boundary and trusts internal types.
- [Type System Discipline](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-type-system-discipline/SKILL.md) makes illegal states unrepresentable.
- [Make Operations Idempotent](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-make-operations-idempotent/SKILL.md) converges retries on the same end state.
- [Migrate Callers Then Delete Legacy APIs](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-migrate-callers-then-delete-legacy-apis/SKILL.md) migrates and deletes in one wave.
- [Separate Before Serializing Shared State](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-separate-before-serializing-shared-state/SKILL.md) removes the sharing before adding coordination.

The verification principles define what counts as proof:

- [Prove It Works](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-prove-it-works/SKILL.md) verifies the real artifact, not a proxy.
- [Fix Root Causes](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-fix-root-causes/SKILL.md) reproduces and traces to the cause before changing code.
- [Sequence Work into Verifiable Units](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-sequence-verifiable-units/SKILL.md) ends each small unit in a check before starting the next.
- [Test Behavior, Not Implementation](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-test-behavior-not-implementation/SKILL.md) asserts what the code's users can observe, so a test fails when that behavior breaks and survives a change to the internals.
- [Explain the Number](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-explain-the-number/SKILL.md) names what limits a measured number and rules out that it measured something else, before anyone trusts or reports it. [`/benchmark-checklist`](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/benchmark-checklist/SKILL.md) turns it into seven questions you answer from real runs.

The delegation principles keep parallel work sane:

- [Guard the Context Window](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-guard-the-context-window/SKILL.md) routes bulk reading to subagents and keeps findings in the main chat.
- [Never Block on the Human](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-never-block-on-the-human/SKILL.md) proceeds on reversible work and presents the result.

And one meta principle:

- [Encode Lessons in Structure](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/principle-encode-lessons-in-structure/SKILL.md) turns advice you've repeated twice into a lint, check, or script. [`/correct`](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/skills/correct/SKILL.md) applies it to a whole repo, as shown in [Make it yours](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/docs/guide/09-make-it-yours.md#fix-the-environment-with-correct).

Don't memorize the list. Skim it now, then come back when you catch the agent doing something a name here would have prevented. That's how the vocabulary sticks.

Next: [Make it yours](https://github.com/backnotprop/pstack/blob/dc4938dcef15a2b1417cc5457a2e3a5b1bdade37/docs/guide/09-make-it-yours.md).
