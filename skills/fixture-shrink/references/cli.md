# Local JSON reducer

Use this reference when executing or adapting the bundled helper. It requires Node.js 18 or later and uses only built-in modules. The oracle can call another installed runtime or test tool.

## Command

Run `fixture-shrink` if you installed the npm archive. From an extracted skill, replace `fixture-shrink` in these examples with `node <skill-directory>/scripts/shrink.mjs`.

```text
fixture-shrink init --signature <text> ... [--exclude <text> ...] [--out oracle.json] [--stream stderr|stdout] [--exit-code N] [--preserve <pointer> ...] [--stdin] -- <executable> [args ...]
fixture-shrink check <input.json> --oracle <oracle.json> [--cwd <directory>] [--confirmations N]
fixture-shrink reduce <input.json> --oracle <oracle.json> --out <new-directory> [--cwd <directory>] [--max-runs N] [--confirmations N] [--focus <pointer> ...] [--shrink-strings] [--compact]
fixture-shrink --help
fixture-shrink --version
```

`init` writes a new oracle file using the literal arguments after `--`. It defaults to exit code `1` and `stderr`. Repeat `--signature` for all required fragments, `--exclude` for forbidden fragments, and `--preserve` for JSON pointers. Use a standalone `{input}` argument for file checkers or pass `--stdin` for checkers that read standard input. Choose a new oracle filename. Edit the JSON to configure invocation time and output limits.

`check` runs an exact copy of the input bytes in a temporary directory. It exits `0` after all required matches or `2` if a check fails or the source changes, and emits JSON evidence with bounded output previews. It supports fixtures up to 32 MiB to accommodate formatted output from `reduce`. The supplied oracle must be trusted and read-only.

`reduce` can be omitted for compatibility with the earlier syntax. `--cwd` sets the checker working directory. Input, oracle, and output paths are resolved relative to the directory you launch FixtureShrink from.

`--out` must name a new directory whose parent already exists. Keep it outside the source fixture and choose another name for each run. For a nested destination such as `results/repro`, create `results` first (for example, `mkdir results`), then use the new `results/repro` leaf. An existing output directory is never reused, and the original JSON is never the output target. `--max-runs` defaults to 80 and accepts integers from 6 to 10000. It counts oracle invocation attempts, including baselines, rejected candidates, and final replays. Failed process starts consume attempts too.

`--shrink-strings` is a standalone flag with no value. It enables deletion of chunks inside string values as well as the default object-member and array-item deletions. Place it before or after the other flags; duplicates and forms such as `--shrink-strings true` are rejected. Without it, the v0.1 structural strategy and scalar contents are unchanged.

`--compact` writes candidate and result fixtures as single-line JSON followed by a newline. The normalized baseline and final replays use that same format. The default uses two-space indentation. `report.json` and `report.md` keep their readable formatting.

`--confirmations N` requires 2–10 consecutive matches per check and defaults to 2. A mismatch stops that check as soon as it occurs. For `reduce`, the run cap must cover `3 × N` for the two baselines and the final check. The tool starts another candidate only when it can afford up to `N` attempts for that candidate and still reserve `N` for the final check.

`--focus <pointer>` limits candidate edits to the selected JSON subtree. Repeat it to select several subtrees. Ancestors stay in place, including the surrounding array positions. Focus selects where edits are allowed. Preserve pointers protect exact values even within a focused subtree. Overlapping selections allow edits throughout the outermost selected subtree. An empty pointer selects the root. All focus pointers must resolve in the original fixture.

Reduction input must be a UTF-8 JSON file no larger than 1 MiB. The oracle configuration must be no larger than 64 KiB. A leading UTF-8 BOM is accepted. Invalid UTF-8 is rejected.

Run from the directory where the oracle's relative executable and arguments make sense, or pass `--cwd`. Paths in the command are ordinary argument strings. JSON backslashes need escaping. Use an absolute executable path when the desired program is not on `PATH`.

## Oracle configuration

```json
{
  "command": ["node", "examples/catalog/check.mjs", "{input}"],
  "expect": {
    "exit_code": 1,
    "stream": "stderr",
    "includes": "REPRO: normalized-sku-collision"
  },
  "timeout_ms": 3000,
  "max_output_bytes": 65536,
  "preserve": ["/schemaVersion"]
}
```

Unknown fields are rejected. The configuration describes:

| Field | Meaning |
| --- | --- |
| `command` | Nonempty argument array, executed directly without a shell. File mode requires one standalone `{input}` argument. Standard-input mode takes ordinary arguments. |
| `input_mode` | `file` by default, or `stdin` to pass the exact candidate bytes on standard input. |
| `expect.exit_code` | Exact exit code from 0 to 255. For a checker that exits `0`, use distinctive output to identify the target condition. |
| `expect.stream` | `stdout` or `stderr`; only the selected stream is matched. |
| `expect.includes` | A nonempty, case-sensitive literal substring or an array of required substrings. Every listed substring must appear. |
| `expect.excludes` | Optional literal substring or array. Any occurrence of a listed substring rejects the match. The same selected stream is used. |
| `timeout_ms` | Maximum time per invocation, from 50 to 60000 milliseconds; defaults to 3000. An invocation that times out cannot be accepted. |
| `max_output_bytes` | Combined stdout and stderr limit, from 1024 to 1048576 bytes; defaults to 65536. Overflow cannot be accepted. |
| `preserve` | JSON pointers that must exist initially and retain their original values in every candidate; defaults to `[]`. |

In file mode, the placeholder becomes the current candidate's path, including for the original-byte baseline. Your command must accept an arbitrary input path. In standard-input mode, the checker reads the candidate bytes until EOF. Shell operators, redirections, wildcards, `$VARIABLE`, and command substitution have no shell meaning in the argument array. Use an existing executable or a wrapper that prints a distinctive signature when it observes the intended condition.

Each invocation receives a fresh, exclusively created candidate file. The helper rejects modifications or file replacements and removes that exact temporary path after the run. Both output streams must be valid UTF-8; malformed output is unresolved. On timeout or overflow, cleanup requests termination of the owned process group on POSIX or its process tree on Windows, with bounded pipe cleanup. Escaped descendants may remain; this does not isolate the oracle.

JSON pointer examples: `/schemaVersion`, `/request/method`, `/items/0/id`. Escape a literal `~` as `~0` and `/` as `~1`. Protecting a subtree preserves its whole value and can prevent substantial reduction. Array pointers refer to positions; use an oracle invariant if the requirement concerns an entity's identity after elements move.

The reducer skips deletions that would break protected pointers before building a candidate. An array deletion can shift another element into a protected position if all pinned values at that position still match.

## What the helper verifies

1. Run a copy of the original bytes and require the signature for every confirmation.
2. Parse and serialize JSON, then check the normalized input. Stop if formatting or duplicate-key normalization changes the observed failure.
3. Try removing object members and chunks of arrays. If string mode is enabled, also try removing chunks of Unicode code points from string values. Keep a smaller candidate after it matches on every confirmation. Keep protected values unchanged.
4. Replay the final selected candidate for the required number of confirmations before writing `reduced.json`.

String values stay unchanged unless `--shrink-strings` is set. String mode deletes code points without splitting a valid UTF-16 surrogate pair. It does not normalize Unicode or guarantee grapheme-cluster boundaries: a combining mark or part of a joined emoji can be removed independently. String-valued roots are supported. Object keys, numbers, booleans, null values, and JSON types are never rewritten. Protected strings and protected subtrees retain their exact original values and are skipped before string-candidate enumeration.

String candidates use deterministic partitions from large chunks down to individual code points. After accepting a change, traversal restarts from the root. The search can stop at its budget or after finding no accepted candidate among its supported deletions; neither outcome establishes a global minimum.

Numbers outside JavaScript's safe integer range and nonfinite numeric results are rejected to avoid silently changing their values. Whitespace and duplicate object keys do not survive normalization; this is unsuitable for reducing a JSON parser's formatting or duplicate-key bug.

Matching the signature is an observation, not evidence that every failure has the same underlying cause. Choose a precise oracle and inspect the result. Two repetitions catch some instability; they do not establish determinism.

## Artifacts and outcomes

The output directory contains `report.json` and `report.md` with the actual attempts. A verified run also writes `reduced.json`. An unstable final candidate or changed source may leave `candidate.json`, which is explicitly unverified. Inspect the status and final replay evidence before reusing it. Errors discovered before the output directory is created do not produce a report.

The JSON report includes source and result sizes and hashes, normalized size, the working directory, oracle settings, ordered run observations, and a reduction trace. `normalization.output_format` records `pretty` or `compact`. `limits.confirmations` records the required matches per check, shown as `required_confirmations` by the CLI. `reduction.candidates_tested` counts candidates that reached the oracle. `reduction_options.shrink_strings` records the selected mode. String trace entries use `remove_string_chunks[start:end]`, with code-point indexes and the JSON pointer of the string value. Each observation records its phase, verdict, exit code, timeout and output-limit flags, duration, and bounded output previews. Previews are limited to 2048 JavaScript characters per stream. The matcher uses the complete captured output within the configured byte limit.

Reports and the stdout summary record absolute local paths, including the source path, working directory, and output location. Replace private machine-specific prefixes before publishing evidence; inspect command arguments, output previews, and fixtures too. The helper does not sanitize sharing copies automatically.

## In-memory and file APIs

`reduce.mjs` exports `minimize(input, {test, maxCandidates, preserve, shrinkStrings: false, focus: []})`. Its asynchronous `test(candidate, metadata)` returns `interesting`, `uninteresting`, `unresolved`, or `stop`. `maxCandidates` counts callback invocations. The CLI separately enforces the complete process budget. Inputs and callback candidates do not alias the reducer's internal accepted state.

`shrink.mjs` exports `shrinkFile(inputPath, oraclePath, outputPath, {maxRuns: 80, cwd: process.cwd(), shrinkStrings: false, compact: false, confirmations: 2, focus: []})`. `shrinkStrings` and `compact` accept boolean values. Both fixture formats run the baseline, candidate confirmation, final replay, source preservation, and output-integrity checks. Focused paths appear in `reduction_options.focus` in the report.

| Exit | Meaning |
| --- | --- |
| `0` | Final replays matched. Reduction may be partial when status is `budget_exhausted`. |
| `1` | Invalid arguments, configuration, file access, or another operational error. |
| `2` | Original or normalized baseline did not reproduce consistently, or the source changed during the run; no verified reduced fixture. |
| `3` | A final replay failed to match, so the resulting candidate remains unverified. |

With the default two confirmations, a budget of six runs covers the four baselines and two final replays. Budget at least eight runs to try a candidate. If a run is interrupted, treat unfinished artifacts as incomplete and start with a new output directory.

The reducer does not make network requests itself. Your oracle is an arbitrary program: it can access files, network, services, and credentials available to that process. Review it first, keep it read-only when possible, and use disposable resources when a test inherently mutates state. A timeout is a limit on the invocation, not a system-wide isolation guarantee.
