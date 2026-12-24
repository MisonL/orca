/**
 * What the desktop's look channels answer (M5 §4.6/§4.7): the suggestions a look left behind and
 * its per-project state. Split from `steward-view-types` for its line budget; re-exported there so
 * the IPC, preload and renderer layers keep one import site. One value lives here besides the types:
 * the note cap, so the pane's input bound and the store's verdict read the same number (D-M5-11).
 */
import type { StewardError } from './steward-view-types'

/** The cap on the note a person leaves when dismissing (design §4.10); the store holds the verdict. */
export const SUGGESTION_NOTE_MAX = 500

/**
 * One suggestion as the pane reads it. `enabled` is the profile's, not the ledger's: the renderer
 * already holds that block, so this view carries only ledger facts.
 */
export type StewardSuggestionView = {
  id: number
  projectId: string
  runId: string
  title: string
  why: string
  ask: string
  link: string | null
  status: 'open' | 'dismissed' | 'expired' | 'started'
  createdAt: number
  /** When the row left open (M5 §4.10); null while it still asks. */
  resolvedAt: number | null
  /** The note a person left on dismissal; '' when none was written (§4.10, D-M5-11). */
  resolutionNote: string
}

export type StewardListSuggestionsArgs = {
  /** Omitted lists every project's open suggestions, newest first. */
  projectId?: string
}

export type StewardListSuggestionsResult = { suggestions: StewardSuggestionView[] } | StewardError

/** One suggestion named for a lifecycle write; a project id keeps another project's row out of reach. */
export type StewardSuggestionTargetArgs = { projectId: string; id: number }

/**
 * Dismissal is the one write that may carry a note (§4.10): a shape check only lives at this edge —
 * the length is the store's to judge, one verdict for one input.
 */
export type StewardDismissSuggestionArgs = StewardSuggestionTargetArgs & { note?: string }

/** The dismissed rows a person can read back; omitted names every project. */
export type StewardListDismissedSuggestionsArgs = { projectId?: string }

export type StewardListDismissedSuggestionsResult =
  | { suggestions: StewardSuggestionView[] }
  | StewardError

/** 开始 answers the `ask` the store held, which the compose pre-fills (the person may edit it). */
export type StewardStartSuggestionResult = { goal: string } | StewardError

/** One project's look facts, as the settings section shows them (M5 §4.6). */
export type StewardLookStatusView = {
  projectId: string
  lastLookAt: number | null
  failureStreak: number
  pausedAt: number | null
  pausedReason: string | null
}

export type StewardLookStatusResult = { statuses: StewardLookStatusView[] } | StewardError

/** 重新开启 names the project whose pause a person lifts (M5 §4.6: the pause is per project). */
export type StewardClearLookAroundPauseArgs = { projectId: string }
