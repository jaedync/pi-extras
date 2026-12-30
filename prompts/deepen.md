---
description: Agree on the crux of a task first, then go deep into its raw material before building
argument-hint: "[task]"
---
# Deepen

The task: ${@:-the task in this conversation}

Work in two steps. Build nothing in step 1.

## 1. Name the crux

Most of a task is routine, or someone has solved it already. Look at what exists first: in this project, in its dependencies and in the wider world. Then find the one hard problem that is left. That is the crux.

- State it in one or two sentences, with the evidence that it is the hard part, and with what takes care of everything else.
- If nothing hard is left, name the existing tool or feature that does the job, and stop there.
- Give your reason for each choice, also for the ones that look obvious.

Then wait until the user agrees that this is the crux.

## 2. Go down, not wide

Keep the scope small and spend the effort on depth:

- Start at the source: the docs, the type definitions, the library's code, the protocol, the raw data. A summary of them does not count.
- Treat the approach in the request, or in the code today, as one candidate. Find out how the maintainers of each tool mean it to be used, and whether it does the job already.
- Fix the cause. When only a workaround seems possible, say so and ask.
- Before the first line of code, ask what a specialist in this field would read, measure and rule out. Do that.
- Prefer the smallest result that solves the whole crux.

If you give work to a subagent, give it the agreed crux and the rules of step 2.
