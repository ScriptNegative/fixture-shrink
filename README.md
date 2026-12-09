![FixtureShrink: smaller JSON, clearer bugs](assets/banner.svg)

# FixtureShrink

**Make the failing JSON smaller. Keep the failure reproducible.**

Large fixture, obscure bug, too much irrelevant data. FixtureShrink removes JSON object members and array chunks, then reruns your existing test command to check that the intended failure still appears. Opt into string-value reduction when the noise is inside a message or payload field.

A portable **Agent Skill** with an optional **zero-dependency Node.js CLI**. No service, API key, or model download is needed by the helper.

**[Run the demo](#try-it-in-30-seconds) · [Install the CLI](#install-the-cli) · [See the recorded run](evals/results.md)**

In the bundled demo, a 34-product JSON fixture shrinks from **13,548 to 235 bytes**. The resulting two-product fixture reproduces the same SKU collision in both verification runs.

## Install the CLI

With Node.js 18 or later, install the package directly from the [GitHub release](https://github.com/ScriptNegative/fixture-shrink/releases/tag/v0.3.0):

```sh
npm install --global https://github.com/ScriptNegative/fixture-shrink/releases/download/v0.3.0/fixture-shrink-0.3.0.tgz
fixture-shrink --version
```

You can also download the `.tgz` from the release and install it from disk.

From a checkout, use `npm install --global .` or run `node skills/fixture-shrink/scripts/shrink.mjs` directly. The skill ZIP contains the standalone Node helper and the agent instructions.

## Try it in 30 seconds

With Node.js 18 or later, clone this repository and run from its root:

```sh
git clone https://github.com/ScriptNegative/fixture-shrink.git
cd fixture-shrink
node skills/fixture-shrink/scripts/shrink.mjs examples/catalog/input.json --oracle examples/catalog/oracle.json --out catalog-repro --max-runs 200
```

Open `catalog-repro/reduced.json` and `catalog-repro/report.md`, then replay it:

```sh
node examples/catalog/check.mjs catalog-repro/reduced.json
```

The demo deliberately loses a product when two distinct SKUs are indexed under the same normalized key. The checker prints `REPRO: normalized-sku-collision` and exits with code 1. Other validation errors also exit with 1, but have a different signature and are rejected by the reducer.

This is a planted, reproducible example — not a production incident or a performance benchmark. Your run's report contains the actual sizes, oracle attempts, and outcome.

In the recorded local run, **34 products / 13,548 bytes became 2 products / 235 bytes** after 81 oracle invocation attempts. Both final replays produced the target signature. [Evidence and limitations](evals/results.md).

## Reduce the text inside JSON

Structural deletion cannot shorten one long message that contains the bug. `--shrink-strings` also removes chunks from string values, while keeping the same failure checks, protected values, and run budget.

Try the message decoder example in two new directories:

```sh
node skills/fixture-shrink/scripts/shrink.mjs examples/message/input.json --oracle examples/message/oracle.json --out message-structure --max-runs 200
node skills/fixture-shrink/scripts/shrink.mjs examples/message/input.json --oracle examples/message/oracle.json --out message-repro --max-runs 400 --shrink-strings
node examples/message/check.mjs message-repro/reduced.json
```

The planted decoder splits a `note:` envelope at every colon and loses the rest of its content. The checker requires `REPRO: truncated-message`, rather than accepting an unrelated validation error. Compare both reduced files and their actual reports. String mode deletes Unicode code points, keeping surrogate pairs together; it does not normalize text or preserve whole grapheme clusters such as every combining sequence or joined emoji.

In the recorded local runs, the 4,007-byte input became **2,760 bytes with structural deletion** and **48 bytes with string mode** (`note::`). They used 10 and 117 oracle invocations respectively, with both final replays matching in each run. This demonstrates the difference on this planted fixture, not a general speed or cost improvement. [Recorded evidence](evals/results.md).

## What you get

| Before | After a verified run |
| --- | --- |
| A bulky JSON fixture that triggers an error | A smaller candidate that replayed the specified failure twice |
| A broad “the test failed” signal | An explicit exit code and selected output fragment |
| Manual deletion with an uncertain stopping point | A bounded search and a record of actual attempts |

- **Preserve the failure you mean.** Require both the configured exit code and a distinctive substring on stdout or stderr.
- **Keep required values.** Pin JSON pointers such as `/schemaVersion`.
- **Shorten payload text when useful.** Enable `--shrink-strings`; string values stay unchanged by default.
- **Save compact JSON.** Pass `--compact` to verify and save single-line fixtures with a trailing newline.
- **Reduce one part of a fixture.** Pass `--focus /events` to reduce the events while keeping the surrounding batch data.
- **Reuse checkers that read standard input.** Use `init --stdin` and require several literal markers when one message covers multiple outcomes.
- **Bound repeated work.** Limit oracle invocation attempts, per-run time, and captured output.
- **Review the evidence.** Baselines, accepted reductions, and final replays are recorded locally.

## Use it with an agent

Copy the complete [`skills/fixture-shrink`](skills/fixture-shrink) folder into your host's skill directory. Keep its scripts and reference together.

| Host | Typical project-local location |
| --- | --- |
| Codex | `.agents/skills/fixture-shrink/` |
| Claude Code | `.claude/skills/fixture-shrink/` |
| Other Agent Skills hosts | The skill directory documented by that host |

Host loading and invocation differ; a compatible folder format does not guarantee that every chat product can execute local programs. The CLI also works without a skill loader.

Example request:

> Use FixtureShrink to reduce `fixtures/failing-response.json`. The existing checker is `node tests/check-response.mjs <input>`. Preserve the `REPRO: duplicate-event` failure and `/schemaVersion`. Keep the source fixture unchanged and report the actual reduction and replays.

The skill asks the agent to establish a precise oracle first, reduce the fixture, then explain what the evidence supports.

## Bring your own failure

FixtureShrink calls your existing checker. An *oracle* is the checker command plus the exit code and output text that identify the specific bug. Create one, verify the input, then reduce and replay it:

```sh
fixture-shrink init --signature "REPRO: duplicate-event" --preserve /schemaVersion -- node tests/check-response.mjs '{input}'
fixture-shrink check fixtures/failing-response.json --oracle oracle.json
fixture-shrink reduce fixtures/failing-response.json --oracle oracle.json --out response-repro --max-runs 80
fixture-shrink check response-repro/reduced.json --oracle oracle.json
```

`init` defaults to exit code `1` and `stderr`. Use `--exit-code` and `--stream stdout` to match your checker. `check` verifies the raw bytes twice by default and prints the observed exit code and output previews. Pass `--cwd` to `check` and `reduce` when the checker expects a different project directory.

### Standard input and focused reduction

The batch example reads JSON from standard input. It exits with code `0` and reports a duplicate event and its region. The oracle requires both messages and rejects validation output. From a source checkout, run:

```sh
node skills/fixture-shrink/scripts/shrink.mjs reduce examples/stdin/input.json --oracle examples/stdin/oracle.json --out batch-repro --focus /events --compact
node skills/fixture-shrink/scripts/shrink.mjs check batch-repro/reduced.json --oracle examples/stdin/oracle.json
```

The result keeps the batch metadata and retains the two EU events needed to reproduce the duplicate. Use `--focus` multiple times to allow reductions in several subtrees. Use `--preserve` when creating an oracle to protect a specific value inside those subtrees.

To configure a checker like this yourself, pass `init --stdin --stream stdout --exit-code 0`, repeat `--signature` for each required fragment, and add `--exclude` for each forbidden fragment. The command after `--` receives the JSON on standard input.

### Multiple confirmations

For an intermittent failure, require three consecutive matches with `--confirmations 3`. From a source checkout, try this with the catalog example:

```sh
node skills/fixture-shrink/scripts/shrink.mjs reduce examples/catalog/input.json --oracle examples/catalog/oracle.json --out catalog-repro-strict --confirmations 3 --max-runs 250
node skills/fixture-shrink/scripts/shrink.mjs check catalog-repro-strict/reduced.json --oracle examples/catalog/oracle.json --confirmations 3
```

You can also write or edit the oracle file directly:

```json
{
  "command": ["node", "tests/check-response.mjs", "{input}"],
  "expect": {
    "exit_code": 1,
    "stream": "stderr",
    "includes": "REPRO: duplicate-event"
  },
  "timeout_ms": 3000,
  "max_output_bytes": 65536,
  "preserve": ["/schemaVersion"]
}
```

File-based checkers use one standalone `{input}` argument. Standard-input checkers use `"input_mode": "stdin"` and receive the file bytes on standard input. Commands use an argument array and run without a shell. Run from the directory expected by your command and choose a new output directory for each reduction.

```sh
node skills/fixture-shrink/scripts/shrink.mjs fixtures/failing-response.json --oracle oracle.json --out response-repro --max-runs 80
```

The oracle is your own program and runs with your permissions. Prefer a local, read-only test. Repeated executions can have side effects if your program writes files or calls services; the helper provides no isolation.

## How acceptance works

The original bytes, normalized JSON, accepted candidates, and final result each need two matches by default. `--confirmations` sets the required count for each of those checks. FixtureShrink writes `reduced.json` after the final check passes. A timeout, failure to start the command, or output overflow is never treated as an interesting failure.

The run cap includes these checks. With three confirmations, the two baselines and final verification need nine runs. A candidate may need three more. A run can exhaust its budget and still return a verified partial reduction. The report shows the outcome and the required confirmation count.

## Scope and limits

FixtureShrink deletes structure and, when explicitly enabled, chunks from string values. It never rewrites object keys, numbers, booleans, null values, or JSON types. It does not reduce source code or discover a root cause. A matching output fragment is only as specific as your oracle. Repeated checks catch some flaky behavior, but cannot prove determinism or global minimality. The oracle must accept an arbitrary candidate path; filename-sensitive failures need a suitable wrapper.

Input is limited to 1 MiB of UTF-8 JSON. Parsing and serialization normalize whitespace and duplicate keys. Unsafe integer values and nonfinite numeric results are rejected. Use a different reducer for formatting-sensitive JSON parser bugs. Reduced fixtures and reports may still contain secrets; inspect them before sharing.

See the [full CLI reference](skills/fixture-shrink/references/cli.md), [existing alternatives](docs/alternatives.md), [catalog example](examples/catalog), and [message example](examples/message).

## Contribute

Useful contributions include tricky JSON fixtures, clearer failure oracles, cross-platform fixes, and reduction cases that stop too early. Include a small, redacted reproducer, the command you ran, and the report. State whether a failure is deterministic and remove credentials, personal data, and proprietary data before submitting it.

Test-case reduction has a long history. [JS Delta](https://github.com/wala/jsdelta), [Shrink Ray](https://github.com/DRMacIver/shrinkray), and [Picire](https://github.com/renatahodovan/picire) offer broader or different capabilities. FixtureShrink focuses on a small, reviewable JSON workflow for coding agents and local use.

MIT licensed. Built by [ScriptNegative](https://github.com/ScriptNegative).
