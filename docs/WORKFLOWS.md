# Headless project workflows

The workflow runner uses a `bridge.workflow.json` configuration to package project context, drive ChatGPT turns, and run configured validation and repair steps. Bridge records workflow state and the evidence required to resume or discard interrupted runs.

## CLI

Run these commands from the project directory or pass a config path:

```text
bridge workflow init [path]
bridge workflow validate [path]
bridge workflow run [path]
bridge workflow resume [path]
bridge workflow discard [path]
bridge workflow serve [path]
```

`init` creates a starting configuration. `validate` checks the configuration before running it. `run` executes the configured workflow and exits with its outcome. `serve` runs the Bridge server and workflow observer for ongoing operation. See [the example configuration](../bridge.workflow.example.json) and `bridge workflow --help` for options.

## Workflow workers and results

An independent workflow worker reads the primary Bridge's authenticated observed-turn stream and imports artifacts into its own file store. The primary Bridge owns the extension connection. The [workflow architecture](../ARCHITECTURE.md#workflow-v3) describes run state, recovery, and local effects.

Automated project results use the `.zipflow/result.json` archive metadata contract. Bridge validates the archive and derives the effective changes from the transactional diff.
