# Distribution

This directory defines the release and shipping boundary for the product.

Current release surfaces:

- `apps/emulator/` for the runnable emulator process
- `templates/emulator/` for the first-party container image definition
- `dist/platform-images/` as generated runner/build output, not source

Product source stays in the main repo. Runtime reports and logs are generated locally and are not committed.
