import * as core from '@actions/core'
import { ApolloClient, InMemoryCache, HttpLink, gql } from '@apollo/client'
import { setContext } from '@apollo/client/link/context'
import fetch from 'cross-fetch'
import { CREATE_APP, UPDATE_APP } from './graphql/mutations.js'
import { GET_APP } from './graphql/queries.js'
import { waitForReadyRevision } from './wait.js'

interface AppResult {
  name: string
  template: Record<string, unknown>
  status: { url: string; latestReadyRevisionName: string }
}

/** What a create or update wrote, and what to wait for afterwards. */
interface Deployed {
  action: 'created' | 'updated'
  result: AppResult
  /**
   * False when an update left the revision template as it was: Knative then
   * makes no new revision and there is nothing to wait for.
   */
  newRevisionExpected: boolean
}

/**
 * Drop __typename, null and undefined fields so that two templates read from
 * the API compare equal when they describe the same revision.
 */
function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .filter(
          (k) =>
            k !== '__typename' && value[k] !== null && value[k] !== undefined
        )
        .sort()
        .map((k) => [k, normalize(value[k])])
    )
  }
  return value
}

function sameTemplate(a: unknown, b: unknown): boolean {
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))
}

/**
 * Return the data of a GraphQL result or fail when the server sent none
 */
function requireData<T>(data: T | null | undefined): T {
  if (data === null || data === undefined) {
    throw new Error('The GraphQL API returned no data')
  }
  return data
}

/**
 * Create Apollo client for GraphQL requests
 */
function createApolloClient(
  apiUrl: string,
  token: string,
  cloudTenant: string
): ApolloClient {
  const httpLink = new HttpLink({
    uri: apiUrl,
    fetch
  })

  const authLink = setContext((_, { headers }) => {
    return {
      headers: {
        ...headers,
        authorization: token ? `Bearer ${token}` : '',
        'x-tenant': cloudTenant
      }
    }
  })

  return new ApolloClient({
    link: authLink.concat(httpLink),
    cache: new InMemoryCache()
  })
}

/**
 * Parse JSON input or return empty array if invalid
 */
function parseJsonInput(input: string): Record<string, unknown>[] {
  try {
    if (!input) return []
    return JSON.parse(input)
  } catch (error) {
    core.warning(
      `Failed to parse JSON input: ${error instanceof Error ? error.message : String(error)}`
    )
    return []
  }
}

/**
 * Deep merge two objects
 * @param target The target object to merge into
 * @param source The source object to merge from
 * @returns The merged object
 */
function deepMerge<T extends Record<string, unknown>>(
  target: T,
  source: Record<string, unknown>
): T {
  const output = { ...target } as T

  if (isObject(target) && isObject(source)) {
    Object.keys(source).forEach((key) => {
      const targetValue = target[key]
      const sourceValue = source[key]

      if (isObject(sourceValue)) {
        if (!(key in target)) {
          Object.assign(output, { [key]: sourceValue })
        } else {
          output[key as keyof T] = deepMerge(
            targetValue as Record<string, unknown>,
            sourceValue as Record<string, unknown>
          ) as unknown as T[keyof T]
        }
      } else if (Array.isArray(sourceValue)) {
        // For arrays, we'll replace the entire array
        // (this is appropriate for env vars, annotations, etc.)
        output[key as keyof T] = sourceValue as unknown as T[keyof T]
      } else {
        Object.assign(output, { [key]: sourceValue })
      }
    })
  }

  return output
}

/**
 * Check if value is an object
 */
function isObject(item: unknown): item is Record<string, unknown> {
  return Boolean(item && typeof item === 'object' && !Array.isArray(item))
}

/**
 * Remove __typename fields recursively from an object
 */
function removeTypenames<T>(obj: T): T {
  if (!obj || typeof obj !== 'object') return obj

  if (Array.isArray(obj)) {
    return obj.map(removeTypenames) as unknown as T
  }

  const result = { ...obj } as Record<string, unknown>

  // Remove __typename field if it exists
  if ('__typename' in result) {
    delete result.__typename
  }

  // Process all properties recursively
  for (const key in result) {
    if (result[key] && typeof result[key] === 'object') {
      result[key] = removeTypenames(result[key])
    }
  }

  return result as T
}

/**
 * The main function for the action.
 */
export async function run(): Promise<void> {
  try {
    // Get action inputs
    const serviceName = core.getInput('service_name', { required: true })
    const image = core.getInput('image', { required: true })
    const envVarsJson = core.getInput('env_vars')
    const resourceLimitsCpu = core.getInput('resource_limits_cpu')
    const resourceLimitsMemory = core.getInput('resource_limits_memory')
    const resourceRequestsCpu = core.getInput('resource_requests_cpu')
    const resourceRequestsMemory = core.getInput('resource_requests_memory')
    const containerPort = parseInt(
      core.getInput('container_port') || '8080',
      10
    )
    const portName = core.getInput('port_name')
    const imagePullSecretName =
      core.getInput('image_pull_secret_name') || 'regcred'
    const volumesJson = core.getInput('volumes')
    const volumeMountsJson = core.getInput('volume_mounts')
    const annotationsJson = core.getInput('annotations')
    const labelsJson = core.getInput('labels')
    const waitForReadyInput = core
      .getInput('wait_for_ready')
      .trim()
      .toLowerCase()
    if (!['', 'true', 'false'].includes(waitForReadyInput)) {
      throw new Error('wait_for_ready must be "true" or "false"')
    }
    const waitForReady = waitForReadyInput !== 'false'
    const readyTimeoutInput = core.getInput('ready_timeout_seconds').trim()
    const readyTimeoutSeconds = readyTimeoutInput
      ? Number(readyTimeoutInput)
      : 300
    if (!Number.isInteger(readyTimeoutSeconds) || readyTimeoutSeconds <= 0) {
      throw new Error('ready_timeout_seconds must be a positive whole number')
    }

    // Validate and clean image name
    const cleanImage = image.trim()
    if (!cleanImage) {
      throw new Error('Image name cannot be empty')
    }

    // Validate image format
    if (cleanImage.endsWith(':')) {
      throw new Error(
        'Image name cannot end with a colon. Please provide a valid image tag.'
      )
    }

    // Check if image has a valid format
    if (!cleanImage.includes('/') && !cleanImage.includes(':')) {
      core.warning(
        'Image name does not include a registry or tag. Consider using a full image reference.'
      )
    }

    // Log input parameters for debugging
    core.info(`Service name: ${serviceName}`)
    core.info(`Image: ${cleanImage}`)
    core.info(`Container port: ${containerPort}`)
    core.info(
      `Resource limits - CPU: ${resourceLimitsCpu}, Memory: ${resourceLimitsMemory}`
    )
    core.info(
      `Resource requests - CPU: ${resourceRequestsCpu}, Memory: ${resourceRequestsMemory}`
    )
    core.info(`Image pull secret: ${imagePullSecretName}`)

    // Validate resource limits format
    if (
      resourceLimitsCpu &&
      !resourceLimitsCpu.match(/^\d+m$|^\d+\.\d+$|^\d+$/)
    ) {
      throw new Error(
        'Resource limits CPU must be in format like "500m", "0.5", or "1"'
      )
    }
    if (
      resourceLimitsMemory &&
      !resourceLimitsMemory.match(/^\d+[KMGTPEZYkmgtpezy]i?$/)
    ) {
      throw new Error(
        'Resource limits Memory must be in format like "512Mi", "1Gi", etc.'
      )
    }
    if (
      resourceRequestsCpu &&
      !resourceRequestsCpu.match(/^\d+m$|^\d+\.\d+$|^\d+$/)
    ) {
      throw new Error(
        'Resource requests CPU must be in format like "100m", "0.1", or "1"'
      )
    }
    if (
      resourceRequestsMemory &&
      !resourceRequestsMemory.match(/^\d+[KMGTPEZYkmgtpezy]i?$/)
    ) {
      throw new Error(
        'Resource requests Memory must be in format like "128Mi", "1Gi", etc.'
      )
    }

    // Get environment variables
    const apiUrl =
      process.env.RSO_API_URL || 'https://gateway.cloud.rso.dev/graphql'
    const apiToken = process.env.RSO_DEV_ACCESS_TOKEN
    const cloudTenant = process.env.RSO_CLOUD_TENANT
    core.info(`Using API URL: ${apiUrl}`)
    core.info(`Cloud tenant: ${cloudTenant}`)
    // The API picks the cluster from the service account behind the token.
    // A cluster name in the workflow broke every deploy when the clusters
    // were renamed, so it is no longer sent.
    if (process.env.RSO_CLUSTER_ID) {
      core.warning(
        'RSO_CLUSTER_ID is ignored: the API picks the cluster from the service account. Remove it from the workflow.'
      )
    }

    if (!cloudTenant) {
      throw new Error('RSO_CLOUD_TENANT environment variable is required')
    }

    if (!apiToken) {
      throw new Error('RSO_DEV_ACCESS_TOKEN environment variable is required')
    }

    // Validate API URL
    try {
      new URL(apiUrl)
    } catch (error) {
      core.error(
        `Invalid API URL: ${apiUrl} - ${error instanceof Error ? error.message : String(error)}`
      )
      throw new Error(`Invalid API URL: ${apiUrl}`)
    }

    // Parse JSON inputs
    const envVars = parseJsonInput(envVarsJson)
    const volumes = parseJsonInput(volumesJson)
    const volumeMounts = parseJsonInput(volumeMountsJson)
    const annotations = parseJsonInput(annotationsJson)
    const labels = parseJsonInput(labelsJson)
    core.debug(
      `Parsed environment variables: ${JSON.stringify(envVars, null, 2)}`
    )
    core.debug(`Parsed volumes: ${JSON.stringify(volumes, null, 2)}`)
    core.debug(`Parsed volume mounts: ${JSON.stringify(volumeMounts, null, 2)}`)
    core.debug(`Parsed annotations: ${JSON.stringify(annotations, null, 2)}`)
    core.debug(`Parsed labels: ${JSON.stringify(labels, null, 2)}`)

    // Validate annotations/labels format (API expects key/value pairs)
    for (const [inputName, entries] of [
      ['annotations', annotations],
      ['labels', labels]
    ] as const) {
      for (const entry of entries) {
        if (!entry.key || typeof entry.key !== 'string') {
          throw new Error(`Each ${inputName} entry must have a "key" field`)
        }
        if (!entry.value || typeof entry.value !== 'string') {
          throw new Error(`Each ${inputName} entry must have a "value" field`)
        }
      }
    }

    // Validate environment variables format
    if (envVars.length > 0) {
      for (const envVar of envVars) {
        if (!envVar.name || typeof envVar.name !== 'string') {
          throw new Error('Environment variables must have a "name" field')
        }
        // Either a literal value or a reference to a key of a Secret in the
        // service's namespace, which keeps the value out of the ksvc spec.
        const ref = (envVar.valueFrom as Record<string, unknown> | undefined)
          ?.secretKeyRef as Record<string, unknown> | undefined
        if (envVar.valueFrom !== undefined) {
          if (envVar.value !== undefined) {
            throw new Error(
              `Environment variable ${envVar.name} must have either "value" or "valueFrom", not both`
            )
          }
          if (
            !ref ||
            typeof ref.name !== 'string' ||
            !ref.name ||
            typeof ref.key !== 'string' ||
            !ref.key
          ) {
            throw new Error(
              `Environment variable ${envVar.name}: "valueFrom" must be {"secretKeyRef":{"name":"<secret>","key":"<key>"}}`
            )
          }
        } else if (!envVar.value || typeof envVar.value !== 'string') {
          throw new Error('Environment variables must have a "value" field')
        }
      }
    }

    // Create Apollo client
    const client = createApolloClient(apiUrl, apiToken, cloudTenant)

    // Test the connection
    core.info('Testing GraphQL connection...')
    try {
      // Smallest valid query. Not introspection: the RSO gateway disables
      // introspection in production and rejects __schema with HTTP 400.
      const testQuery = gql`
        query ConnectionTest {
          __typename
        }
      `
      await client.query({ query: testQuery })
      core.info('GraphQL connection successful')
    } catch (error) {
      core.error(
        `GraphQL connection test failed: ${error instanceof Error ? error.message : String(error)}`
      )
      throw new Error(
        `Failed to connect to GraphQL API: ${error instanceof Error ? error.message : String(error)}`
      )
    }

    // Prepare the new input based on provided parameters
    const newInput = {
      name: serviceName,
      // Labels are applied to the service metadata
      metadata: labels.length > 0 ? { labels } : undefined,
      template: {
        // Annotations are applied to the revision template metadata so that
        // e.g. autoscaling.knative.dev/* annotations take effect
        metadata: annotations.length > 0 ? { annotations } : undefined,
        spec: {
          containers: [
            {
              image: cleanImage,
              env: envVars,
              resources: {
                limits: {
                  cpu: resourceLimitsCpu || undefined,
                  memory: resourceLimitsMemory || undefined
                },
                requests: {
                  cpu: resourceRequestsCpu || undefined,
                  memory: resourceRequestsMemory || undefined
                }
              },
              ports: [
                {
                  containerPort,
                  name: portName || undefined
                }
              ],
              volumeMounts: volumeMounts.length > 0 ? volumeMounts : undefined
            }
          ],
          imagePullSecrets: [
            {
              name: imagePullSecretName
            }
          ],
          volumes: volumes.length > 0 ? volumes : undefined
        }
      }
    }

    let deployed: Deployed | undefined

    // First try to get the existing service
    try {
      core.info(`Fetching existing app: ${serviceName}`)
      core.debug(
        `Query variables: name=${serviceName}, namespace=${cloudTenant}`
      )

      const { data } = await client.query<{ app: AppResult | null }>({
        query: GET_APP,
        variables: {
          name: serviceName,
          namespace: cloudTenant
        }
      })

      const existingService = data?.app

      if (existingService) {
        core.info(`Found existing app, merging configurations`)

        // Convert the existing service to input format
        const existingInput = {
          name: existingService.name,
          template: existingService.template
        }

        // Remove __typename fields from the existing service data
        const cleanExistingInput = removeTypenames(existingInput)

        // Merge the existing service with the new input, giving preference to new values
        const mergedInput = deepMerge(cleanExistingInput, newInput)

        core.debug(
          `Updating app with merged input: ${JSON.stringify(mergedInput, null, 2)}`
        )

        // Update the service with merged configuration
        core.debug(
          `Updating service with variables: input=${JSON.stringify(mergedInput, null, 2)}`
        )

        const updateResult = await client.mutate<{ updateApp: AppResult }>({
          mutation: UPDATE_APP,
          variables: {
            input: mergedInput
          }
        })

        const result = requireData(updateResult.data).updateApp
        deployed = {
          action: 'updated',
          result,
          newRevisionExpected: !sameTemplate(
            existingService.template,
            result.template
          )
        }
      } else {
        throw new Error('Service not found')
      }
    } catch (error) {
      core.error(
        `GraphQL query error: ${error instanceof Error ? error.message : String(error)}`
      )
      core.debug(`Full error details: ${JSON.stringify(error, null, 2)}`)

      // If the GraphQL query returned an error related to service not existing
      if (
        error instanceof Error &&
        (error.message.includes('not found') ||
          error.message === 'Service not found') &&
        !error.message.includes('already exists')
      ) {
        core.info(`Service not found, creating new app: ${serviceName}`)

        try {
          core.debug(
            `Creating service with variables: input=${JSON.stringify(newInput, null, 2)}`
          )

          const { data } = await client.mutate<{ createApp: AppResult }>({
            mutation: CREATE_APP,
            variables: {
              input: newInput
            }
          })

          deployed = {
            action: 'created',
            result: requireData(data).createApp,
            newRevisionExpected: true
          }
        } catch (createError) {
          core.error(
            `Create mutation error: ${createError instanceof Error ? createError.message : String(createError)}`
          )
          core.debug(
            `Full create error details: ${JSON.stringify(createError, null, 2)}`
          )

          // If creation fails with "already exists" error, try updating instead
          if (
            createError instanceof Error &&
            createError.message.includes('already exists')
          ) {
            core.info(
              `Service appears to already exist despite query failure. Trying to update instead.`
            )

            // Since we couldn't get the existing service data, we'll just use the new input
            const { data } = await client.mutate<{ updateApp: AppResult }>({
              mutation: UPDATE_APP,
              variables: {
                input: newInput
              }
            })

            deployed = {
              action: 'updated',
              result: requireData(data).updateApp,
              newRevisionExpected: true
            }
          } else {
            // Some other error occurred during creation
            core.error(
              `Unexpected error during service creation: ${createError instanceof Error ? createError.message : String(createError)}`
            )
            throw createError
          }
        }
      } else {
        // If a service-exists error occurred during the initial query
        if (
          error instanceof Error &&
          error.message.includes('already exists')
        ) {
          core.info(
            `Service appears to already exist despite query failure. Trying to update instead.`
          )

          // Since we couldn't get the existing service data, we'll just use the new input
          const { data } = await client.mutate<{ updateApp: AppResult }>({
            mutation: UPDATE_APP,
            variables: {
              input: newInput
            }
          })

          deployed = {
            action: 'updated',
            result: requireData(data).updateApp,
            newRevisionExpected: true
          }
        } else {
          // Some other error occurred
          core.error(
            `Unexpected error during service query: ${error instanceof Error ? error.message : String(error)}`
          )
          throw error
        }
      }
    }

    if (!deployed) throw new Error('The app was neither created nor updated')
    const { action, result } = deployed
    core.info(`The API accepted the ${action} app: ${serviceName}`)

    let url = result.status?.url ?? ''
    // The mutation answers with the status from before Knative reconciled the
    // write, i.e. the revision that was ready until now ('' for a new app).
    let revisionName = result.status?.latestReadyRevisionName ?? ''

    if (!waitForReady) {
      core.info('wait_for_ready is false: not waiting for the new revision')
    } else if (!deployed.newRevisionExpected) {
      core.warning(
        `The update left the revision template of ${serviceName} unchanged, so Knative makes no new revision. ` +
          `Not waiting; the latest ready revision is ${revisionName || '(none)'}. ` +
          'If an earlier deploy of this same spec failed, it is still failed: the API does not expose that.'
      )
    } else {
      const ready = await waitForReadyRevision(client, {
        serviceName,
        namespace: cloudTenant,
        previousReadyRevision: revisionName,
        timeoutSeconds: readyTimeoutSeconds
      })
      revisionName = ready.revisionName
      url = ready.url || url
    }

    core.setOutput('service_url', url)
    core.setOutput('revision_name', revisionName)
    core.info(`Successfully ${action} app: ${serviceName}`)
    core.info(`Service URL: ${url}`)
  } catch (error) {
    // Fail the workflow run if an error occurs
    if (error instanceof Error) core.setFailed(error.message)
    else core.setFailed('An unknown error occurred')
  }
}
