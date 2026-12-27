import type { CommandSpec } from '../args'
import { LOCAL_COMMAND_FLAGS } from '../args'

export const STEWARD_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['steward', 'ledger', 'list'],
    summary: 'List every run recorded in the steward ledger on this machine',
    usage: 'orca steward ledger list [--open] [--include-payload] [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'open', 'include-payload'],
    examples: [
      'orca steward ledger list --json',
      'orca steward ledger list --open',
      'orca steward ledger list --include-payload'
    ],
    notes: [
      'Reads the ledger file directly: it never contacts a runtime, so the desktop app does not have to be running.',
      'Every state is listed, including terminal ones such as needs-human. --open narrows the list to the states recovery can still act on (launching, running, recovering).',
      'Runs are ordered by the last thing the ledger recorded about them, newest first. A missing ledger reads as an empty list and is never created by this command.',
      'The ledger is read from a snapshot copy, so the file on disk is never opened: a ledger that crashed with frames still to replay keeps them for the recovery that needs them.',
      'Every run and every project event carries `handled`, the same marker the steward view reads (`handledAt !== null`). The view’s pending count is: runs with state needs-human and handled false, plus project events with kind launch-failed and handled false. —open narrows only the runs, so a pending count recomputed from an --open listing is not the view’s number.',
      'The JSON view carries the 20 most recent project events per project (`projectEvents`) plus every unhandled launch-failed event, however old: a launch that failed before it became a run is a pending decision too, and a window alone would drop an old one. A pending count is therefore complete on this listing, while the event list as a whole is not a full history. Project events never hold argv, prompts or environment.',
      'When the most recent run that ended without a bill is known, the listing names why (`unpriced: <reason> (run <id>, <time>)` in text; `costUnavailable` in JSON, null when no ending has failed to price or the marker is unreadable). A later priced ending does not clear it — the timestamp shows how old the answer is — and --open narrows only the runs, not this line.',
      '--include-payload adds the recorded command line, launch arguments, environment and raw event payloads. Those can contain prompts and credentials.'
    ]
  },
  {
    path: ['steward', 'ledger', 'show'],
    summary: 'Show one steward ledger run and its most recent events',
    usage: 'orca steward ledger show <runId> [--include-payload] [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'run', 'include-payload'],
    positionalArgs: ['run'],
    examples: [
      'orca steward ledger show 6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f --json',
      'orca steward ledger show 6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f --include-payload'
    ],
    notes: [
      'Read-only: the ledger is read from a snapshot copy, so the file on disk is never opened and nothing is changed next to it.',
      'Events are the twenty most recent, oldest first. By default each carries its kind, time and payload size; --include-payload prints the stored JSON payload verbatim, which can contain prompts and credentials.',
      'The recorded command line, launch arguments and environment are printed only with --include-payload for the same reason.'
    ]
  },
  {
    path: ['steward', 'ledger', 'decisions'],
    summary: 'List the router’s judgements, or recompute one decision’s snapshot digest',
    usage:
      'orca steward ledger decisions [--project <id>] [--task <id>] [--verify <decisionId>] [--include-sensitive] [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'project', 'task', 'verify', 'include-sensitive'],
    examples: [
      'orca steward ledger decisions --json',
      'orca steward ledger decisions --project project-1 --task task-1',
      'orca steward ledger decisions --verify 12 --json'
    ],
    notes: [
      'Read-only: the ledger is read from a snapshot copy, so the file on disk is never opened and nothing next to it changes. Every judgement is listed, oldest first, with its trigger, stage, rule, verdict and snapshot digest.',
      'The prompt, the verdict reason, the dispatch goal and the acceptance criteria are recorded verbatim, so they print masked as “（含提示词，已隐藏）”. --include-sensitive prints the original text.',
      '--verify <decisionId> recomputes sha256 of the decision’s stored snapshot and compares it with the digest recorded beside it, then prints the verdict (matched or mismatched) and the complete snapshot. A mismatched digest exits 1; with --json the same number is in the output as `exitCode`.',
      'The snapshot is printed verbatim even without --include-sensitive — that is, it is NOT masked. Recomputing the digest needs the exact bytes that were digested, so the report’s first line says the snapshot below is unmasked (JSON: `snapshotMasked: false`). Do not share that output.',
      '--verify answers about one decision, so it cannot be combined with --project, --task or --include-sensitive; naming any of them is an invalid_argument rather than being ignored.',
      'A missing ledger lists nothing and is never created. `--verify` on a missing ledger, or on a decision the ledger does not hold, is an error.',
      '`--verify` also rejudges the rule (`rules` in the JSON, a second line in the report): the snapshot digest only proves the inputs were not edited, not that the judgement was the one the rule table reaches. A decision written before schema v9 carries no recorded trigger or plan, so it cannot be rejudged and is reported as `legacy-unverifiable` — never as a match.'
    ]
  },
  {
    path: ['steward', 'ledger', 'suggestions'],
    summary: 'Read the suggestion queue a look must not duplicate (read-only)',
    usage: 'orca steward ledger suggestions [--project <id>] [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'project'],
    examples: [
      'orca steward ledger suggestions --project project-1',
      'orca steward ledger suggestions --json'
    ],
    notes: [
      'Read-only: the ledger is read from a snapshot copy, so the file on disk is never opened and nothing next to it changes. The queue’s own store projection answers — this command holds no SQL of its own.',
      'Answers one project: its open suggestions, then the dismissed ones that still sit inside the 30-day window (the store lists dismissals resolution-first, so this is the same set `steward suggest` refuses a repeat against). That is what a look reads before it proposes.',
      'Inside a dispatched steward run the project comes from that run’s ledger row; outside one, name --project. A --project that names another project than the run’s own row is refused rather than quietly retargeted, as is a project the ledger does not hold. Neither given: exit 2, nothing read. A named project with no ledger file is an empty listing, like `steward ledger list`.',
      'Nothing here is a judgement input: no verdict, card, budget or look state reads this output.'
    ]
  },
  {
    path: ['steward', 'suggest'],
    summary: 'Record one suggestion from a look (only inside a dispatched look run)',
    usage: 'orca steward suggest --title <text> --why <text> --ask <text> [--link <url>]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'title', 'why', 'ask', 'link'],
    examples: [
      'orca steward suggest --title "flake in build" --why "the build failed twice today" --ask "fix the retry loop" --link https://github.com/acme/app/issues/7'
    ],
    notes: [
      'Writes: this records one suggestion in the ledger, as part of a look that is still in flight.',
      'Only inside a dispatched look run: ORCA_STEWARD_RUN names the run and ORCA_STEWARD_TASK the task. Anything else exits 2 and writes nothing.',
      'The store refuses (exit 2, one reason line on stderr) a task that is not a look, a run that already has an outcome, the fourth suggestion of one run, a key already suggested by the same run, a key inside a 30-day dismissal window, and text that looks like a secret. `—link` is normalized (host case, trailing slash, fragment) so two spellings of one page collide.',
      'Exit codes: 0 written (the suggestion id on stdout); 2 refused, nothing written; 1 the ledger could not be read or written.'
    ]
  },
  {
    path: ['steward', 'migrate'],
    summary: 'Upgrade the steward ledger to this build’s schema once nothing is running',
    usage: 'orca steward migrate [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS],
    examples: ['orca steward migrate', 'orca steward migrate --json'],
    notes: [
      'Writes: this is one of the two steward commands that change the ledger (the other is `steward verify`, which records one command event).',
      'The upgrade only happens once the ledger has drained: no run is in flight, and no queued claim is still waiting to be judged. A pending claim that already has a stalled-claim card does not block it — that claim waits on a person, and nothing would ever answer it.',
      'Exits 0 when the ledger is already current or was just upgraded, 3 when it has not drained (nothing is changed), 1 when there is no ledger or it belongs to a newer build.',
      'A marker file is written beside the ledger for the duration of the upgrade: a `verify` that was already running when the upgrade started reports `evidence: missing` instead of writing into a half-migrated file.'
    ]
  }
]
