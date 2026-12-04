# scripts-obfuscate

## Overview

Community of 18 nodes

- **Size**: 18 nodes
- **Cohesion**: 0.1884
- **Dominant Language**: javascript

## Members

| Name | Kind | File | Lines |
|------|------|------|-------|
| getObfuscator | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.js | 42-56 |
| resolveStrength | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.js | 151-157 |
| collectJsFiles | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.js | 164-173 |
| obfuscateCode | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.js | 183-190 |
| obfuscateFile | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.js | 198-204 |
| obfuscateTree | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.js | 212-228 |
| run | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.js | 235-259 |
| makeFixture | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 19-54 |
| test:preserves ES-module export/import names while scrambling locals and strings@L64 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 64-81 |
| test:copies non-JS assets and vendor code verbatim@L83 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 83-101 |
| test:obfuscated module is still executable and behaviourally identical@L103 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 103-114 |
| test:obfuscated build preserves a native dynamic-import module edge@L116 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 116-127 |
| test:in-place mode rewrites source files without a copy@L129 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 129-141 |
| test:resolveStrength: flag > env var > default, and rejects unknown names@L151 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 151-168 |
| test:light leaves strings in clear text; balanced and maximum encode them@L170 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 170-180 |
| readBoard | Function | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 172-176 |
| test:maximum preset still produces an executable, correct module@L182 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 182-188 |
| test:obfuscateCode surfaces a labelled error on invalid input@L190 | Test | /Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js | 190-192 |

## Execution Flows

No execution flows pass through this community.

## Dependencies

### Outgoing

- `join` (39 edge(s))
- `readFileSync` (12 edge(s))
- `equal` (12 edge(s))
- `writeFileSync` (11 edge(s))
- `mkdtempSync` (7 edge(s))
- `tmpdir` (7 edge(s))
- `match` (4 edge(s))
- `doesNotMatch` (4 edge(s))
- `mkdirSync` (3 edge(s))
- `deepEqual` (3 edge(s))
- `existsSync` (2 edge(s))
- `relative` (2 edge(s))
- `notEqual` (2 edge(s))
- `add` (2 edge(s))
- `throws` (2 edge(s))

### Incoming

- `join` (18 edge(s))
- `/Users/niravshah/git/symphony/scripts/obfuscate-spa.js` (13 edge(s))
- `equal` (12 edge(s))
- `/Users/niravshah/git/symphony/scripts/obfuscate-spa.test.js` (11 edge(s))
- `readFileSync` (10 edge(s))
- `mkdtempSync` (5 edge(s))
- `tmpdir` (5 edge(s))
- `match` (4 edge(s))
- `doesNotMatch` (4 edge(s))
- `deepEqual` (3 edge(s))
- `notEqual` (2 edge(s))
- `add` (2 edge(s))
- `throws` (2 edge(s))
- `lazyAdd` (1 edge(s))
