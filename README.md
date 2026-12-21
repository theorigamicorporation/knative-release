# Knative Release Action

[![GitHub Super-Linter](https://github.com/actions/typescript-action/actions/workflows/linter.yml/badge.svg)](https://github.com/super-linter/super-linter)
![CI](https://github.com/actions/typescript-action/actions/workflows/ci.yml/badge.svg)
[![Check dist/](https://github.com/actions/typescript-action/actions/workflows/check-dist.yml/badge.svg)](https://github.com/actions/typescript-action/actions/workflows/check-dist.yml)
[![CodeQL](https://github.com/actions/typescript-action/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/actions/typescript-action/actions/workflows/codeql-analysis.yml)

This GitHub Action deploys a container image as an app on RSO Cloud without
dealing with Kubernetes complexity.

**Author**: The Origami Corporation

## Features

- Simple interface for deploying apps
- Handles both creation and updates automatically
- Abstracts away all Kubernetes YAML complexity
- Only requires a container image and basic configuration
- Outputs the service URL and revision name

## Usage

```yaml
- name: Deploy app
  uses: theorigamicorporation/knative-release@v1
  with:
    service_name: my-service
    image: reg.rso.dev/my-project/image:tag
    env_vars: |
      [
        {"name":"API_URL", "value":"https://api.example.com"},
        {"name":"NODE_ENV", "value":"production"},
        {"name":"API_KEY", "valueFrom":{"secretKeyRef":{"name":"my-app-env","key":"API_KEY"}}}
      ]
    resource_limits_cpu: '1000m'
    resource_limits_memory: '512Mi'
    resource_requests_cpu: '500m'
    resource_requests_memory: '256Mi'
  env:
    RSO_DEV_ACCESS_TOKEN: ${{ secrets.RSO_DEV_ACCESS_TOKEN }}
    RSO_CLOUD_TENANT: ${{ secrets.RSO_CLOUD_TENANT }}
```

## Inputs

| Input                      | Description                                              | Required | Default   |
| -------------------------- | -------------------------------------------------------- | -------- | --------- |
| `service_name`             | Name of the app to deploy                                | Yes      | -         |
| `image`                    | Container image to deploy                                | Yes      | -         |
| `env_vars`                 | Environment variables in JSON format                     | No       | `[]`      |
| `annotations`              | Revision template annotations in JSON format             | No       | `[]`      |
| `labels`                   | Service labels in JSON format                            | No       | `[]`      |
| `resource_limits_cpu`      | CPU resource limit (e.g., "500m")                        | No       | -         |
| `resource_limits_memory`   | Memory resource limit (e.g., "512Mi")                    | No       | -         |
| `resource_requests_cpu`    | CPU resource request (e.g., "100m")                      | No       | -         |
| `resource_requests_memory` | Memory resource request (e.g., "128Mi")                  | No       | -         |
| `container_port`           | Container port to expose                                 | No       | `8080`    |
| `port_name`                | Name of the port (must be "h2c" or "http1" if specified) | No       | -         |
| `image_pull_secret_name`   | Image pull secret name                                   | No       | `regcred` |
| `volumes`                  | Volumes in JSON format                                   | No       | -         |
| `volume_mounts`            | Container volume mounts in JSON format                   | No       | -         |
| `wait_for_ready`           | Wait for the new revision to become ready                | No       | `true`    |
| `ready_timeout_seconds`    | How long to wait for the new revision, in seconds        | No       | `300`     |

## Environment Variables

| Variable               | Description                                                     | Required |
| ---------------------- | --------------------------------------------------------------- | -------- |
| `RSO_DEV_ACCESS_TOKEN` | Bearer token for the RSO API                                    | Yes      |
| `RSO_CLOUD_TENANT`     | Cloud tenant (sent as `x-tenant` header, used as the namespace) | Yes      |
| `RSO_API_URL`          | API URL (defaults to `https://gateway.cloud.rso.dev/graphql`)   | No       |

The API picks the cluster from the service account behind
`RSO_DEV_ACCESS_TOKEN`. The workflow names no cluster. `RSO_CLUSTER_ID` is no
longer read: if a workflow still sets it, the action logs a warning and ignores
it.

## Outputs

| Output          | Description                        |
| --------------- | ---------------------------------- |
| `service_url`   | The URL of the deployed app        |
| `revision_name` | The name of the new ready revision |

## Example with Annotations and Labels

```yaml
- name: Deploy with Annotations and Labels
  uses: theorigamicorporation/knative-release@v1
  with:
    service_name: my-service
    image: reg.rso.dev/my-project/image:tag
    annotations: |
      [
        {"key":"autoscaling.knative.dev/minScale", "value":"1"},
        {"key":"autoscaling.knative.dev/maxScale", "value":"5"}
      ]
    labels: |
      [
        {"key":"app", "value":"my-app"},
        {"key":"environment", "value":"production"}
      ]
  env:
    RSO_DEV_ACCESS_TOKEN: ${{ secrets.RSO_DEV_ACCESS_TOKEN }}
    RSO_CLOUD_TENANT: ${{ secrets.RSO_CLOUD_TENANT }}
```

Annotations are applied to the revision template metadata (so
`autoscaling.knative.dev/*` annotations take effect); labels are applied to the
service metadata.

## How It Works

This action:

1. Takes your inputs and constructs an app definition
1. First attempts to update an existing service with the same name
1. If the service doesn't exist, creates a new one
1. Waits for Knative to report a new ready revision (unless
   `wait_for_ready: false`)
1. Returns the service URL and revision name as outputs

## Waiting for the new revision

A deploy is not done when the API accepts it: Knative still has to pull the
image and start the new revision. If that fails (an image it cannot pull, a
container that crashes on start), Knative keeps all traffic on the previous
revision. So by default the action polls the app every 5 seconds until the
latest ready revision is a new one, and fails the step if none is ready within
`ready_timeout_seconds` (300 by default). It logs a line whenever the app's
status changes. `revision_name` is then the new ready revision.

The RSO API reports the app's latest ready revision, not the revision Knative
created last or why it failed. So a failed revision shows up as the timeout, and
the error message cannot give the failure reason: look at the app in the console
for it. An update that leaves the revision template unchanged (e.g. re-running a
deploy of the same image) makes no new revision; the action then does not wait
and logs a warning.

Set `wait_for_ready: false` to get the old behavior: the step ends as soon as
the API accepts the change.

## Behind the Scenes

This action uses the RSO GraphQL API to deploy your app. It handles all the
complexity of Kubernetes manifests, letting you focus on your application.

All Kubernetes complexity is completely abstracted away. You only need to
provide your container image and basic configuration.

## License

This project is licensed under the [MIT License](LICENSE).
