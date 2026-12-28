# Third-party notices

This package contains code derived from packages published by DeepSeek as part of
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness). Those packages are
licensed under the MIT License, and the MIT License requires that their copyright
notice and permission notice be retained in copies and substantial portions of the
software. The notices are reproduced below.

## Derived code

| File in this package | Derived from | What was reproduced |
|---|---|---|
| `inline-helpers.js` | `@deepseek-ai/dsh-tools` | `defineTool`: the schema subset used by the two tool definitions, and argument-validation wording/ordering |
| `inline-helpers.js` | `@deepseek-ai/dsh-subagent` | `delegationDepthOf` (the parent selection now calls the public `Agent.model.current()` API) |
| `takeover.js` | `@deepseek-ai/dsh-tool-subagent` | Tool and parameter descriptions, delegation `guidance` prose, `delegationModelRequest`, `requestedAgentOptions`, `preflightChildLlmRoute`, preset selection, default-route routing |

The copies were compared against the upstream implementations at
`@deepseek-ai/dsh-*` versions `0.3.0-rc.2` and `0.4.0-rc.1` (the parent-selection
signature changed in 0.4). Re-run that comparison after an upstream change; the
local copies are the ones to update, never the other way round.

## License of the packages listed above

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

The packages above were distributed under this same notice: `@deepseek-ai/dsh-tools`,
`@deepseek-ai/dsh-subagent` and `@deepseek-ai/dsh-tool-subagent`.
