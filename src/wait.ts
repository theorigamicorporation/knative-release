import * as core from '@actions/core'
import type { ApolloClient } from '@apollo/client'
import { GET_APP } from './graphql/queries.js'

export const POLL_INTERVAL_MS = 5000

/** The status the API gives for an app (GraphQL type `AppStatus`). */
export interface AppStatus {
  url?: string | null
  latestReadyRevisionName?: string | null
  /** lastTransitionTime of the service's Ready condition. */
  lastUpdatedTimestamp?: string | null
}

export interface WaitOptions {
  serviceName: string
  namespace: string
  /** latestReadyRevisionName before the write ('' for a new app). */
  previousReadyRevision: string
  timeoutSeconds: number
}

class AppGoneError extends Error {}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

const describe = (status: AppStatus | undefined): string =>
  status
    ? `latest ready revision ${status.latestReadyRevisionName ? `'${status.latestReadyRevisionName}'` : '(none)'}, ` +
      `Ready condition last changed ${status.lastUpdatedTimestamp || '(never)'}`
    : 'no status read yet'

/**
 * Wait until Knative reports a new ready revision for the app.
 *
 * The API's `AppStatus` exposes only `latestReadyRevisionName`, `url` and the
 * time the service's Ready condition last changed. It does not expose
 * `latestCreatedRevisionName`, the Ready condition's status/reason/message or
 * the revisions themselves. So the only signal of success is that
 * `latestReadyRevisionName` moves off the revision that was ready before the
 * write; a revision that fails (ContainerMissing, RevisionFailed, ...) never
 * becomes ready, and shows up here only as the timeout.
 *
 * @returns the new ready revision's name
 */
export async function waitForReadyRevision(
  client: ApolloClient,
  opts: WaitOptions
): Promise<{ revisionName: string; url: string }> {
  const { serviceName, namespace, previousReadyRevision, timeoutSeconds } = opts
  const deadline = Date.now() + timeoutSeconds * 1000

  core.info(
    `Waiting up to ${timeoutSeconds}s for a new revision of ${serviceName} to become ready ` +
      `(previously ready: ${previousReadyRevision ? `'${previousReadyRevision}'` : '(none)'})`
  )

  let lastSeen: AppStatus | undefined
  let lastState = ''
  let lastError = ''

  for (;;) {
    try {
      const { data } = await client.query<{
        app: { status: AppStatus } | null
      }>({
        query: GET_APP,
        variables: { name: serviceName, namespace },
        // Every poll has to reach the API, not Apollo's cache.
        fetchPolicy: 'no-cache'
      })
      const app = data?.app
      if (!app) {
        throw new AppGoneError(
          `App ${serviceName} disappeared while waiting for it to become ready`
        )
      }
      lastError = ''
      lastSeen = app.status
      const state = `${app.status.latestReadyRevisionName ?? ''}|${app.status.lastUpdatedTimestamp ?? ''}`
      if (state !== lastState) {
        core.info(`${serviceName}: ${describe(app.status)}`)
        lastState = state
      }
      const ready = app.status.latestReadyRevisionName ?? ''
      if (ready && ready !== previousReadyRevision) {
        core.info(`Revision ${ready} is ready`)
        return { revisionName: ready, url: app.status.url ?? '' }
      }
    } catch (error) {
      if (error instanceof AppGoneError) throw error
      const message = error instanceof Error ? error.message : String(error)
      // A failed poll is not a failed deploy: keep polling until the deadline.
      if (message !== lastError) {
        core.warning(`Polling ${serviceName} failed: ${message}`)
        lastError = message
      }
    }

    if (Date.now() + POLL_INTERVAL_MS > deadline) break
    await sleep(POLL_INTERVAL_MS)
  }

  throw new Error(
    `No new revision of ${serviceName} became ready within ${timeoutSeconds}s. ` +
      `Last seen: ${describe(lastSeen)}${lastError ? ` (last poll error: ${lastError})` : ''}. ` +
      'Knative keeps serving the previously ready revision. The new revision most likely failed ' +
      '(e.g. ContainerMissing when the image cannot be pulled, or a container that does not start); ' +
      'the RSO API does not expose the revision status, so check the app in the console ' +
      '(or `kubectl get revisions`) for the reason.'
  )
}
