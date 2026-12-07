/**
 * §6.4's third control family, one project at a time: the names the host sent (never a path), a
 * paused marker, and the one button that pauses or resumes that project. Extracted from
 * `StewardRemotePane` to keep the pane inside its line budget — the same split rationale as
 * `steward-tabs.tsx`.
 */
import type React from 'react'
import { translate } from '@/i18n/i18n'
import type {
  StewardRemoteControlArg,
  StewardRemoteProject
} from '../../../../shared/steward-remote-types'
import { nextLocalMidnight } from './steward-remote-model'

/** The design system's focus ring (see `ui/button.tsx`), for the row's raw button. */
const FOCUS_RING = 'focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'

export function StewardRemoteProjects({
  projects,
  control
}: {
  projects: readonly StewardRemoteProject[]
  control: (arg: StewardRemoteControlArg) => void
}): React.JSX.Element | null {
  if (projects.length === 0) {
    return null
  }
  return (
    <div data-steward-remote-projects="" className="mt-3">
      <h3 className="text-xs font-medium text-muted-foreground">
        {translate(
          'auto.components.steward.steward.remote.projectsHeading',
          'Projects on that machine'
        )}
      </h3>
      <ul className="mt-1 space-y-1">
        {projects.map((project) => {
          const name = project.displayName ?? project.projectRef
          return (
            <li
              key={project.projectRef}
              data-steward-remote-project={project.projectRef}
              data-paused={project.autoPaused ? 'true' : 'false'}
              className="flex flex-wrap items-baseline gap-x-2 text-sm"
            >
              <span>{name}</span>
              {project.autoPaused ? (
                <span className="text-xs text-muted-foreground">
                  {translate('auto.components.steward.steward.remote.projectPaused', 'Paused')}
                </span>
              ) : null}
              <button
                type="button"
                // Every row's visible wording is the same, so the accessible name carries the
                // project: a screen reader hears which one this control acts on.
                aria-label={
                  project.autoPaused
                    ? translate(
                        'auto.components.steward.steward.remote.projectResumeLabel',
                        'Resume {{value0}} now',
                        { value0: name }
                      )
                    : translate(
                        'auto.components.steward.steward.remote.projectPauseLabel',
                        'Pause {{value0}} until tomorrow',
                        { value0: name }
                      )
                }
                className={`text-xs underline ${FOCUS_RING}`}
                onClick={() =>
                  project.autoPaused
                    ? control({ action: 'resume-project', projectRef: project.projectRef })
                    : control({
                        action: 'pause-project',
                        projectRef: project.projectRef,
                        until: nextLocalMidnight(Date.now())
                      })
                }
              >
                {project.autoPaused
                  ? translate('auto.components.steward.steward.remote.resumeNow', 'Resume it now')
                  : translate(
                      'auto.components.steward.steward.remote.pauseUntilTomorrow',
                      'Pause it until tomorrow'
                    )}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}
