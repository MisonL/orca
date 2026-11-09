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
  }
]
