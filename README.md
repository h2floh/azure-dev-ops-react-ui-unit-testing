# Unit test Azure Dev Ops React UI Extensions or how to mock Azure DevOps Extension SDK and API

[![Build Status](https://dev.azure.com/h2floh/Azure%20Dev%20Ops%20React%20UI%20Unit%20Testing/_apis/build/status/Build%20and%20Publish?branchName=main&stageName=Build%20Azure%20DevOps%20Extension&label=Extension%20Build)](https://dev.azure.com/h2floh/Azure%20Dev%20Ops%20React%20UI%20Unit%20Testing/_build/latest?definitionId=1&branchName=main)
[![Azure DevOps coverage](https://img.shields.io/azure-devops/coverage/h2floh/Azure%20Dev%20Ops%20React%20UI%20Unit%20Testing/48/main.svg
)](https://dev.azure.com/h2floh/Azure%20Dev%20Ops%20React%20UI%20Unit%20Testing/_build)
[![Azure DevOps tests](https://img.shields.io/azure-devops/tests/h2floh/Azure%20Dev%20Ops%20React%20UI%20Unit%20Testing/48
)](https://dev.azure.com/h2floh/Azure%20Dev%20Ops%20React%20UI%20Unit%20Testing/_build/latest?definitionId=48&branchName=main)

This repo is showcasing Azure DevOps React based UI Extension unit testing for an advanced example.

## Purpose

The focus is on how to successfully mock the JavaScript/TypeScript based Azure DevOps Extension API and SDK
and how create unit tests to get a statement coverage of 100%.
Including the use of "advanced" features like Azure DevOps event hooks and
integrating with an public Rest API endpoint external to Azure DevOps.

You can copy the [mocking implementation](src/__mocks__) and have a look into the [unit tests](src/Tests) to get ideas
on how to sucessfully mock and spy on the Azure DevOps SDK/API features your project is using.

## Try it out

0. Install Docker and VSCode for the dev container environment, or install Node.js 20.19+ or 22.13+ (prefer a current LTS release).
1. Clone this repo
2. Open the folder in the dev container
3. Install modules

    ```bash
    npm ci --legacy-peer-deps
    ```

4. Run unit tests

    ```bash
    npm run test
    ```

5. You should see the following result

   ![Unit Test Result](docs/images/unit-test-result.png)

6. If you open now the `coverage/cobertura-coverage.xml` file you should see following result

   ![Coverage Report](docs/images/coverage-report.png)

Alternatively you can check out the steps in the provided pipeline [build template](pipelines/build-extension.yml).
The template installs the .NET 11 SDK in the Node.js build container before publishing
coverage with `PublishCodeCoverageResults@2`, which generates the HTML coverage report.

### Dependency maintenance

The install command uses the same legacy peer resolution as CI because the existing
Application Insights React plugin declares React 19 support while this example uses React 17.

Jest 30 and its jsdom environment remove the deprecated `abab` and `domexception` packages.
The updated `tfx-cli` uses UUID 13 instead of UUID 3. The unused TSLint compatibility plugin
has been removed, and ESLint uses `eslint.config.js`.

The `glob` and `minimatch` overrides select security-patched releases where upstream tools
still request vulnerable major versions. Keep these overrides until those tools update their
dependency ranges; recheck linting, tests, coverage, builds, and VSIX packaging when changing them.
Run `npm audit` to check both application and development dependencies.

Some non-security deprecation warnings remain upstream: ESLint 9 is retained because
`eslint-plugin-import` does not yet declare ESLint 10 support, and Jest's jsdom environment
still depends on `whatwg-encoding`.

### TypeScript 7 migration status

The project remains on TypeScript 5.7.3 until the full toolchain supports TypeScript 7.
`ts-loader` 9.5.2 uses a legacy compiler API, `@typescript-eslint` 8.32.1 declares a
TypeScript peer range below 5.9, and `ts-jest` 29.4.15 declares a peer range below 7.
`ts-loader` 10 supports the TypeScript 7.1 API, but upgrading it alone would not resolve
the lint and test incompatibilities. Do not work around these peer ranges with a split
compiler setup: application code must be built, linted, and tested against the same
selected TypeScript toolchain.

Reconsider the TypeScript 7 upgrade once supported lint and test integrations are available.
The GitHub CI workflow runs the build, lint, tests, and extension packaging together; all
must pass before changing the compiler baseline.

## Explaining the advanced example

The Azure DevOps Extension package contains two Work Item Form Control components.

The _VersionedItemLink component_ can link versioned items (files) from a destinct Azure Git repo branch
(configurable in component options) to the work item.
In order to do so it will save the state via a Rest API external to Azure DevOps Services.

The _MultiIdentityPicker component_ let's you select multiple identites from the Azure DevOps Organisation associate
AAD Tenant and saves the information into a text field of the work item.

Main difference between both components is that one will save the state externally
the other internally to Azure DevOps Services.

Both have in common that they will use the JS/TS based Azure DevOps Extension SDK and API
to communicate with Azure DevOps Service and do logging towards an Azure based Application Insights instance.

![Advanced Example](docs/images/high_level_architecture.png)

## Unit testing challenges

There are following 5 challenges for the unit test:

1. Mocking return values of the Azure DevOps Extension SDK methods
2. Trigger the Azure DevOps Extension WorkItemForm events of the control (part of SDK)
3. Mocking return values and classes of the Azure DevOps Extension API
4. Mock the external RestAPI calls and spy on the values transmitted
5. Mocking and spy on the logging methods (Application Insights SDK)

## Beyond unit testing

- We [provide](pipelines) a Azure DevOps Pipeline CI/CD yaml template which can be reused for your project
to build test and deploy extensions to a Staging and Production stage.
- We [provide](dummyrestapi) a dummy Rest API for the ValidationLink Table extension
which showcases the authentication setting to consume the AppToken

## Sequential Dependabot merges

The [Dependabot agentic workflow](.github/workflows/dependabot-merge.md) reviews
updates and processes **one PR per run**, with workflow-wide concurrency to
prevent overlapping merges. It starts after successful completion of
"Auto Increase Extension Version Number" and on pushes to `main`. Dependabot
creates update PRs on Mondays at 04:00 UTC; the workflow retries every 15 minutes
from 04:07 through 09:52 UTC while Dependabot PRs are open. It can also be started
manually in Actions. Later runs reassess the queue; they do not spend runner time
polling CI.

The agent has read-only GitHub access and no shell or PR checkout. A separate,
deterministic safe-output job checks eligibility again, including the inspected
head SHA, current `main` ancestry, bot-only commits, file scope, review objections,
and branch protection. It requires both Azure Pipelines "Build and Publish"
checks from the Azure Pipelines app (ID 9426), with **all** current-head checks
and actual commit statuses successful. Empty legacy status lists do not override
passing checks; empty check lists are never considered green.

Behind/conflicting branches receive `@dependabot rebase`, deduplicated per
head/base pair. Recovery markers are recognized only in comments from the merge
token's authenticated user that start with the corresponding Dependabot command.
If expected CI is still missing after 30 minutes on a head,
`@dependabot recreate` is requested at most once per PR. Pending or failed CI is
never bypassed. Human-modified branches, changes outside `package.json`,
`package-lock.json`, and `azure-devops-extension.json`, and unresolved protection
requirements need manual attention. The agent reviews compatibility and prefers
the newest bump per dependency; it does not blindly merge major upgrades.

### Setup and maintenance

Before publishing the workflow to `main`, configure these **Actions secrets**:

- `COPILOT_GITHUB_TOKEN`: a fine-grained PAT with the **Copilot Requests** account
  permission for Copilot inference. This is a personal repository, so
  organization-billed `copilot-requests: write` is not used.
- `DEPENDABOT_MERGE_TOKEN`: a separate fine-grained PAT belonging to a repository
  writer, restricted to this repository, with **Contents** and **Pull requests**
  read/write and **Checks**, **Commit statuses**, and **Administration** read
  permissions (the latter verifies branch protection). Do not use
  a branch-protection bypass identity. The token is used only in the trusted
  safe-output job to read state, post Dependabot commands, and merge the
  SHA-pinned PR. A user token is needed so those actions can trigger Dependabot
  and subsequent workflows; `GITHUB_TOKEN` suppresses most follow-up events.

Before automatic merges, configure classic branch protection on `main` to
**require branches to be up to date before merging**, require both Azure
Pipelines checks listed above with Azure Pipelines as their expected source
(app ID 9426), and enable **Do not allow bypassing the above settings**
(`enforce_admins`). The handler refuses to merge when it cannot read or verify
these settings; it does not change them. This server-side enforcement prevents
another writer advancing `main` between the client's last read and its merge.
Ruleset-only protection is not currently supported by this verification.

Dependabot-initiated PR events cannot access Actions secrets even with
`pull_request_target`, so processing uses trusted `workflow_run`, push, schedule,
and manual entrypoints instead. The workflow never downloads upstream workflow
artifacts or executes upstream/PR code. The privileged job checks out the
workflow's trusted default-branch SHA, never the PR head.
The compiler pins actions and runtime images. Before reading agent output, the
safe-output script requires `GH_AW_DETECTION_CONCLUSION` to equal `success`;
a successful detection job alone is insufficient because it can contain a
warning or missing evidence. Do not replace the trusted checkout with a PR-head
checkout or expose the merge token to the agent.

Commit the Markdown source, generated `.lock.yml`, and `.github/scripts` together.
Nothing runs until the files are published to `main` and authentication is
configured. Disable **Merge Dependabot updates sequentially** in Actions to pause
the automation. Inactive scheduled workflows in public repositories may also
need re-enabling after GitHub disables them for repository inactivity.

After editing the workflow, install the compiler if needed and regenerate its
lock file:

```bash
gh extension install github/gh-aw
gh aw compile dependabot-merge
node --test .github/scripts/dependabot-merge.node.cjs
```

Inspect the safe-output job's step summary for the actual merge/rebase/recreation
result. Missing permissions, API errors, protection failures, or missing CI after
the bounded recovery are not treated as successful merges. No branch protection,
workflow code, PR descriptions, or review approvals are modified by this workflow.

