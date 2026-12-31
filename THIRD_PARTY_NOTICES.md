# Third-Party Notices

This project patches, but does not redistribute, DeepSeek Harness (`@deepseek-ai/dsh`).
It contains small reference copies of the upstream `dsh-file-reference-local/lib/index.js`
module (pristine and patched) for diffing and verification, and applies runtime edits to
installed upstream client bundles.

The optional client plugin/layout performance patch (`scripts/plugins/manifest.json`,
v0.0.3) contains only minimal source anchors (`old`/`new` substrings) and SHA-256
pins for `dsh-status-rotator`, `dsh-better-sidebar`, and
`@deepseek-ai/dsh-client-ui-layout`. It does not contain or redistribute
third-party plugin packages; users apply the replacements to their own installed
copies.

## DeepSeek Harness (DSH)

- Package: `@deepseek-ai/dsh` (target versions for this patch: `0.4.0-rc.1` and `0.4.0-rc.2`)
- Source: <https://github.com/deepseek-ai/deepseek-harness>
- License: MIT License
- Copyright (c) 2026 DeepSeek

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

This project is an independent community patch and is not affiliated with or
endorsed by DeepSeek.
