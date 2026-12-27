# Changelog

## [1.0.9](https://github.com/god464/automerge-action/compare/v1.0.8...v1.0.9) (2026-12-27)


### Bug Fixes

* fix self-learn ([abd249d](https://github.com/god464/automerge-action/commit/abd249dc36a03a9087de3c22ccf8c7395aa217be))

## [1.0.8](https://github.com/god464/automerge-action/compare/v1.0.7...v1.0.8) (2026-12-05)

### Bug Fixes

- fix ([35ae32d](https://github.com/god464/automerge-action/commit/35ae32dbaca6df7e987c689d0d86af9e6088b95b))

## [1.0.7](https://github.com/god464/automerge-action/compare/v1.0.6...v1.0.7) (2026-11-27)

### Bug Fixes

- drop unused export ([0cd9d45](https://github.com/god464/automerge-action/commit/0cd9d4591b545ce2e19363c11f8b5520b7d169f6))

## [1.0.6](https://github.com/god464/automerge-action/compare/v1.0.5...v1.0.6) (2026-11-22)

### Bug Fixes

- fix bundle ([97f2c88](https://github.com/god464/automerge-action/commit/97f2c88a506bb11d11a2bb0424ddd34b64a1d415))

## [1.0.5](https://github.com/god464/automerge-action/compare/v1.0.4...v1.0.5) (2026-11-22)

### Bug Fixes

- fix bundle ([0777c05](https://github.com/god464/automerge-action/commit/0777c0530cbc5d04f044d5db5ebd3e4c37180beb))

## [1.0.4](https://github.com/god464/automerge-action/compare/v1.0.3...v1.0.4) (2026-11-22)

### Bug Fixes

- target fork repositories safely and harden updates ([340cd4d](https://github.com/god464/automerge-action/commit/340cd4d144bb74454bda1076dd2c9eef001841d1))

## [1.0.3](https://github.com/god464/automerge-action/compare/v1.0.2...v1.0.3) (2026-11-18)

### Bug Fixes

- bound the entire rebase flow with one deadline ([3df1460](https://github.com/god464/automerge-action/commit/3df1460585f7fdcb77b13fcdfd2361131005acfe))
- fail closed when merge state or compare result is unknown ([4087560](https://github.com/god464/automerge-action/commit/40875602e0eae1390a9b6c4e01667ea70fffd1ff))
- pass git auth via config env and harden test fakes ([e5cf4ed](https://github.com/god464/automerge-action/commit/e5cf4eda168d9f0f0d09dea7faf053570b1c3aaa))
- reject malformed GitHub API and webhook payloads ([d1fc860](https://github.com/god464/automerge-action/commit/d1fc86058c05a59983fc3a4cf65bdcede957c903))

## [1.0.2](https://github.com/god464/automerge-action/compare/v1.0.1...v1.0.2) (2026-11-15)

### Bug Fixes

- harden action execution and simplify internals ([bf9225e](https://github.com/god464/automerge-action/commit/bf9225e7ca873469ea72a3ac3b3ad28f6b15dcba))

## [1.0.1](https://github.com/god464/automerge-action/compare/v1.0.0...v1.0.1) (2026-11-11)

### Bug Fixes

- fix config ([524c7f9](https://github.com/god464/automerge-action/commit/524c7f9e9c726058094333746649aa6888d8c2c9))
- fix format ([2473192](https://github.com/god464/automerge-action/commit/247319230129eae50769fdfbfafe1265e95adb07))
- fix format ([9062e78](https://github.com/god464/automerge-action/commit/9062e78c5a839b72e1d0c1a680e525faafc92b98))
- fix imports ([11c4741](https://github.com/god464/automerge-action/commit/11c4741d16af320daf737607bb71111d1c3f8e98))
- remove unused ([d0a62a2](https://github.com/god464/automerge-action/commit/d0a62a257236534d26305d4c36cbb379d80f372a))

## [1.0.0](https://github.com/god464/automerge-action/releases/tag/v1.0.0) (2026-11-08)

### BREAKING CHANGES

- Configuration moved from `MERGE_*`/`UPDATE_*` environment variables to
  action inputs. Outputs were renamed to `merge-result` and
  `pull-request-number`; `author_filtered` was removed.
- The action is now a pure decision core with a thin side-effect shell. Retry,
  label-removal, branch-deletion, approval-count, fork-blocking, base-branch,
  arbitrary-PR, and custom-log configuration were removed.
- Only `pull_request`, `pull_request_review`, `workflow_run`, `check_suite`, and
  `status` events are supported.

### Features

- Independent pure decisions for updating and merging.
- Fixed mergeability mapping with a small bounded retry for unknown states.
- Post-merge update fan-out for other stale pull requests.
- `workflow_run` base-branch push resolution and commit-SHA lookup for
  `status`/`check_suite`.
