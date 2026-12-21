/**
 * Unit tests for the action's main functionality, src/main.ts
 *
 * To mock dependencies in ESM, you can create fixtures that export mock
 * functions and objects. For example, the core module is mocked in this test,
 * so that the actual '@actions/core' module is not imported.
 */
import { jest } from '@jest/globals'
import * as core from '../__fixtures__/core.js'
import * as apolloClient from '../__fixtures__/apollo-client.js'

// Mocks should be declared before the module being tested is imported.
jest.unstable_mockModule('@actions/core', () => core)
jest.unstable_mockModule('@apollo/client', () => apolloClient)
jest.unstable_mockModule('@apollo/client/link/context', () => ({
  setContext: apolloClient.setContext
}))
jest.unstable_mockModule('cross-fetch', () => ({
  default: jest.fn()
}))

// The module being tested should be imported dynamically. This ensures that the
// mocks are used in place of any actual dependencies.
const { run } = await import('../src/main.js')

describe('main.ts', () => {
  beforeEach(() => {
    // Reset all mocks before each test
    jest.clearAllMocks()

    // Set up default mock implementations for required inputs
    core.getInput.mockImplementation((name: string) => {
      const inputs: Record<string, string> = {
        service_name: 'test-service',
        image: 'test-image:latest',
        env_vars: '{}',
        resource_limits_cpu: '100m',
        resource_limits_memory: '512Mi',
        resource_requests_cpu: '50m',
        resource_requests_memory: '256Mi',
        container_port: '8080',
        port_name: 'http1',
        image_pull_secret_name: 'regcred',
        graphql_endpoint: 'http://localhost:4000/graphql',
        graphql_auth_token: 'test-token'
      }
      return inputs[name] || ''
    })

    // Mock environment variables
    process.env.GRAPHQL_ENDPOINT = 'http://localhost:4000/graphql'
    process.env.GRAPHQL_AUTH_TOKEN = 'test-token'
  })

  afterEach(() => {
    jest.resetAllMocks()
    delete process.env.GRAPHQL_ENDPOINT
    delete process.env.GRAPHQL_AUTH_TOKEN
  })

  it('Validates resource limits memory format', async () => {
    // Set invalid memory format
    core.getInput.mockImplementation((name: string) => {
      if (name === 'service_name') return 'test-service'
      if (name === 'image') return 'test-image:latest'
      if (name === 'resource_limits_memory') return '512' // Invalid format - missing units
      return ''
    })

    await run()

    // Verify that the action failed with the correct error message
    expect(core.setFailed).toHaveBeenCalledWith(
      'Resource limits Memory must be in format like "512Mi", "1Gi", etc.'
    )
  })

  it('Validates resource requests memory format', async () => {
    // Set invalid memory format for requests
    core.getInput.mockImplementation((name: string) => {
      if (name === 'service_name') return 'test-service'
      if (name === 'image') return 'test-image:latest'
      if (name === 'resource_requests_memory') return '256MB' // Invalid format - wrong units
      return ''
    })

    await run()

    // Verify that the action failed with the correct error message
    expect(core.setFailed).toHaveBeenCalledWith(
      'Resource requests Memory must be in format like "128Mi", "1Gi", etc.'
    )
  })

  it('Validates CPU format', async () => {
    // Set invalid CPU format
    core.getInput.mockImplementation((name: string) => {
      if (name === 'service_name') return 'test-service'
      if (name === 'image') return 'test-image:latest'
      if (name === 'resource_limits_cpu') return '100MB' // Invalid format for CPU
      return ''
    })

    await run()

    // Verify that the action failed with the correct error message
    expect(core.setFailed).toHaveBeenCalledWith(
      'Resource limits CPU must be in format like "500m", "0.5", or "1"'
    )
  })

  it('Handles missing required inputs', async () => {
    // Return empty for required inputs
    core.getInput.mockImplementation(() => '')

    await run()

    // Should fail when required inputs are missing
    expect(core.setFailed).toHaveBeenCalled()
  })

  describe('Deploy flow', () => {
    beforeEach(() => {
      process.env.RSO_DEV_ACCESS_TOKEN = 'test-token'
      process.env.RSO_CLOUD_TENANT = 'test-tenant'

      // jest.resetAllMocks() wipes the fixture's setContext implementation,
      // so restore it for tests that reach Apollo client construction.
      apolloClient.setContext.mockImplementation(() => ({
        concat: jest.fn((link: unknown) => link)
      }))

      // The connection test query has no variables; the service lookup does.
      // Returning no existing service drives the create path. Once created,
      // the app reports its first revision as ready.
      let created = false
      apolloClient.mockQuery.mockImplementation(async (options) => {
        const opts = options as { variables?: Record<string, unknown> }
        if (opts?.variables) {
          return {
            data: {
              app: created
                ? {
                    name: 'test-service',
                    status: {
                      url: 'https://test-service.example.com',
                      latestReadyRevisionName: 'test-service-00001'
                    }
                  }
                : null
            }
          }
        }
        return { data: { __typename: 'Query' } }
      })
      apolloClient.mockMutate.mockImplementation(async () => {
        created = true
        return {
          data: {
            createApp: {
              status: {
                url: 'https://test-service.example.com',
                latestReadyRevisionName: ''
              }
            }
          }
        }
      })
    })

    afterEach(() => {
      delete process.env.RSO_DEV_ACCESS_TOKEN
      delete process.env.RSO_CLOUD_TENANT
      delete process.env.RSO_CLUSTER_ID
    })

    const getServiceQueryVariables = (): Record<string, unknown> => {
      const call = apolloClient.mockQuery.mock.calls.find(
        (c) => (c[0] as { variables?: unknown })?.variables
      )
      return (call?.[0] as { variables: Record<string, unknown> }).variables
    }

    it('Sends no cluster ID: the API picks it from the service account', async () => {
      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      expect(getServiceQueryVariables()).not.toHaveProperty('clusterId')
      const mutation = apolloClient.mockMutate.mock.calls[0][0] as {
        variables: Record<string, unknown>
      }
      expect(mutation.variables).not.toHaveProperty('clusterId')
      expect(core.warning).not.toHaveBeenCalled()
      expect(core.setOutput).toHaveBeenCalledWith(
        'service_url',
        'https://test-service.example.com'
      )
    })

    it('Ignores RSO_CLUSTER_ID with a warning', async () => {
      process.env.RSO_CLUSTER_ID = 'toc-cluster-prod-o4'

      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('RSO_CLUSTER_ID is ignored')
      )
      expect(getServiceQueryVariables()).not.toHaveProperty('clusterId')
      for (const call of apolloClient.mockMutate.mock.calls) {
        expect(
          (call[0] as { variables: Record<string, unknown> }).variables
        ).not.toHaveProperty('clusterId')
      }
    })

    it('Wires annotations and labels into the service input', async () => {
      core.getInput.mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          service_name: 'test-service',
          image: 'test-image:latest',
          annotations:
            '[{"key":"autoscaling.knative.dev/minScale","value":"1"}]',
          labels: '[{"key":"app","value":"my-app"}]'
        }
        return inputs[name] || ''
      })

      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      const mutateOptions = apolloClient.mockMutate.mock.calls[0][0] as {
        variables: {
          input: {
            metadata?: unknown
            template: { metadata?: unknown }
          }
        }
      }
      expect(mutateOptions.variables.input.template.metadata).toEqual({
        annotations: [{ key: 'autoscaling.knative.dev/minScale', value: '1' }]
      })
      expect(mutateOptions.variables.input.metadata).toEqual({
        labels: [{ key: 'app', value: 'my-app' }]
      })
    })

    it('Omits annotations and labels from the input when not provided', async () => {
      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      const mutateOptions = apolloClient.mockMutate.mock.calls[0][0] as {
        variables: {
          input: {
            metadata?: unknown
            template: { metadata?: unknown }
          }
        }
      }
      expect(mutateOptions.variables.input.metadata).toBeUndefined()
      expect(mutateOptions.variables.input.template.metadata).toBeUndefined()
    })

    it('Fails when an annotation entry is missing a key', async () => {
      core.getInput.mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          service_name: 'test-service',
          image: 'test-image:latest',
          annotations: '[{"value":"1"}]'
        }
        return inputs[name] || ''
      })

      await run()

      expect(core.setFailed).toHaveBeenCalledWith(
        'Each annotations entry must have a "key" field'
      )
    })
    const withEnvVars = (envVars: string) =>
      core.getInput.mockImplementation((name: string) => {
        const inputs: Record<string, string> = {
          service_name: 'test-service',
          image: 'test-image:latest',
          env_vars: envVars
        }
        return inputs[name] || ''
      })

    it('Passes secretKeyRef env vars through to the service input', async () => {
      withEnvVars(
        '[{"name":"PLAIN","value":"x"},{"name":"API_KEY","valueFrom":{"secretKeyRef":{"name":"app-env","key":"API_KEY"}}}]'
      )

      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      const mutateOptions = apolloClient.mockMutate.mock.calls[0][0] as {
        variables: {
          input: { template: { spec: { containers: { env: unknown }[] } } }
        }
      }
      expect(
        mutateOptions.variables.input.template.spec.containers[0].env
      ).toEqual([
        { name: 'PLAIN', value: 'x' },
        {
          name: 'API_KEY',
          valueFrom: { secretKeyRef: { name: 'app-env', key: 'API_KEY' } }
        }
      ])
    })

    it('Fails when an env var has both value and valueFrom', async () => {
      withEnvVars(
        '[{"name":"API_KEY","value":"x","valueFrom":{"secretKeyRef":{"name":"app-env","key":"API_KEY"}}}]'
      )

      await run()

      expect(core.setFailed).toHaveBeenCalledWith(
        'Environment variable API_KEY must have either "value" or "valueFrom", not both'
      )
    })

    it('Fails when a secretKeyRef has no key', async () => {
      withEnvVars(
        '[{"name":"API_KEY","valueFrom":{"secretKeyRef":{"name":"app-env"}}}]'
      )

      await run()

      expect(core.setFailed).toHaveBeenCalledWith(
        'Environment variable API_KEY: "valueFrom" must be {"secretKeyRef":{"name":"<secret>","key":"<key>"}}'
      )
    })
  })

  describe('Waiting for the new revision', () => {
    const template = (image: string) => ({
      spec: { containers: [{ image, ports: [{ containerPort: 8080 }] }] }
    })
    const app = (ready: string, lastUpdated = '2026-12-21T10:00:00Z') => ({
      name: 'test-service',
      template: template('test-image:old'),
      status: {
        url: 'https://test-service.example.com',
        latestReadyRevisionName: ready,
        lastUpdatedTimestamp: lastUpdated
      }
    })

    let inputs: Record<string, string>
    // What successive polls of the app return; the last entry repeats.
    let polls: Record<string, unknown>[]

    beforeEach(() => {
      jest.useFakeTimers()
      process.env.RSO_DEV_ACCESS_TOKEN = 'test-token'
      process.env.RSO_CLOUD_TENANT = 'test-tenant'
      apolloClient.setContext.mockImplementation(() => ({
        concat: jest.fn((link: unknown) => link)
      }))
      inputs = { service_name: 'test-service', image: 'test-image:new' }
      core.getInput.mockImplementation((name: string) => inputs[name] || '')

      polls = [app('test-service-00002')]
      let lookups = 0
      apolloClient.mockQuery.mockImplementation(async (options) => {
        const opts = options as { variables?: Record<string, unknown> }
        if (!opts?.variables) return { data: { __typename: 'Query' } }
        // The first lookup is the one before the update.
        if (lookups++ === 0) return { data: { app: app('test-service-00002') } }
        return { data: { app: polls.length > 1 ? polls.shift() : polls[0] } }
      })
      apolloClient.mockMutate.mockResolvedValue({
        data: {
          updateApp: {
            ...app('test-service-00002'),
            template: template('test-image:new')
          }
        }
      })
    })

    afterEach(() => {
      jest.useRealTimers()
      delete process.env.RSO_DEV_ACCESS_TOKEN
      delete process.env.RSO_CLOUD_TENANT
    })

    const pollCount = () =>
      apolloClient.mockQuery.mock.calls.filter(
        (c) => (c[0] as { variables?: unknown })?.variables
      ).length - 1

    it('Succeeds once the new revision is ready', async () => {
      polls = [
        app('test-service-00002', '2026-12-21T10:05:00Z'),
        app('test-service-00002', '2026-12-21T10:05:00Z'),
        app('test-service-00003', '2026-12-21T10:05:12Z')
      ]
      const done = run()
      await jest.advanceTimersByTimeAsync(10_000)
      await done

      expect(core.setFailed).not.toHaveBeenCalled()
      expect(core.setOutput).toHaveBeenCalledWith(
        'revision_name',
        'test-service-00003'
      )
      expect(core.setOutput).toHaveBeenCalledWith(
        'service_url',
        'https://test-service.example.com'
      )
      expect(pollCount()).toBe(3)
      // A line per state change, not per poll.
      const stateLines = core.info.mock.calls.filter((c) =>
        String(c[0]).startsWith('test-service: latest ready revision')
      )
      expect(stateLines).toHaveLength(2)
      // Polls bypass Apollo's cache.
      const poll = apolloClient.mockQuery.mock.calls.at(-1)?.[0] as {
        fetchPolicy?: string
      }
      expect(poll.fetchPolicy).toBe('no-cache')
    })

    it('Fails when the new revision never becomes ready (ContainerMissing)', async () => {
      // A revision whose image cannot be pulled never becomes ready: Knative
      // keeps the old one as the latest ready revision.
      inputs.ready_timeout_seconds = '30'
      polls = [app('test-service-00002', '2026-12-21T10:05:00Z')]
      const done = run()
      await jest.advanceTimersByTimeAsync(31_000)
      await done

      expect(core.setFailed).toHaveBeenCalledTimes(1)
      const message = String(core.setFailed.mock.calls[0][0])
      expect(message).toContain(
        'No new revision of test-service became ready within 30s'
      )
      expect(message).toContain("latest ready revision 'test-service-00002'")
      expect(message).toContain('ContainerMissing')
      expect(core.setOutput).not.toHaveBeenCalled()
      expect(pollCount()).toBe(7)
    })

    it('Times out with the default of 300s and reports what it last saw', async () => {
      polls = [app('test-service-00002')]
      const done = run()
      await jest.advanceTimersByTimeAsync(295_000)
      expect(core.setFailed).not.toHaveBeenCalled()
      await jest.advanceTimersByTimeAsync(10_000)
      await done

      expect(core.setFailed).toHaveBeenCalledWith(
        expect.stringContaining(
          "within 300s. Last seen: latest ready revision 'test-service-00002', Ready condition last changed 2026-12-21T10:00:00Z"
        )
      )
    })

    it('Keeps polling through a failed poll', async () => {
      let n = 0
      polls = []
      apolloClient.mockQuery.mockImplementation(async (options) => {
        const opts = options as { variables?: Record<string, unknown> }
        if (!opts?.variables) return { data: { __typename: 'Query' } }
        n++
        if (n === 1) return { data: { app: app('test-service-00002') } }
        if (n === 2) throw new Error('socket hang up')
        return { data: { app: app('test-service-00003') } }
      })
      const done = run()
      await jest.advanceTimersByTimeAsync(5_000)
      await done

      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('socket hang up')
      )
      expect(core.setFailed).not.toHaveBeenCalled()
      expect(core.setOutput).toHaveBeenCalledWith(
        'revision_name',
        'test-service-00003'
      )
    })

    it('Does not wait when wait_for_ready is false', async () => {
      inputs.wait_for_ready = 'false'
      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      expect(pollCount()).toBe(0)
      expect(core.setOutput).toHaveBeenCalledWith(
        'revision_name',
        'test-service-00002'
      )
    })

    it('Does not wait when the update left the template unchanged', async () => {
      apolloClient.mockMutate.mockResolvedValue({
        data: { updateApp: app('test-service-00002') }
      })
      await run()

      expect(core.setFailed).not.toHaveBeenCalled()
      expect(pollCount()).toBe(0)
      expect(core.warning).toHaveBeenCalledWith(
        expect.stringContaining('no new revision')
      )
      expect(core.setOutput).toHaveBeenCalledWith(
        'revision_name',
        'test-service-00002'
      )
    })

    it('Rejects an invalid ready_timeout_seconds', async () => {
      inputs.ready_timeout_seconds = '5m'
      await run()

      expect(core.setFailed).toHaveBeenCalledWith(
        'ready_timeout_seconds must be a positive whole number'
      )
    })
  })
})
