import type { CommandSpec } from '../args'
import { LOCAL_COMMAND_FLAGS } from '../args'

export const STEWARD_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['steward', 'ledger', 'list'],
    summary: 'List every run recorded in the steward ledger on this machine',
    usage: 'orca steward ledger list [--open] [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'open'],
    examples: ['orca steward ledger list --json', 'orca steward ledger list --open'],
    notes: [
      'Reads the ledger file directly: it never contacts a runtime, so the desktop app does not have to be running.',
      'Every state is listed, including terminal ones such as needs-human. --open narrows the list to the states recovery can still act on (launching, running, recovering).',
      'Runs are ordered by the last thing the ledger recorded about them, newest first. A missing ledger reads as an empty list and is never created by this command.'
    ]
  },
  {
    path: ['steward', 'ledger', 'show'],
    summary: 'Show one steward ledger run and its most recent events',
    usage: 'orca steward ledger show <runId> [--json]',
    allowedFlags: [...LOCAL_COMMAND_FLAGS, 'run'],
    positionalArgs: ['run'],
    examples: ['orca steward ledger show 6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f --json'],
    notes: [
      'Read-only, like `orca steward ledger list`: the ledger is opened with SQLite query_only, so nothing is written.',
      'Events are the twenty most recent, oldest first. `payload` is the JSON string exactly as the ledger stored it.'
    ]
  }
]
