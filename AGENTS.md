# Repository Agent Guidelines

## No Backwards Compatibility

- **Never add or preserve backwards compatibility.** Everything in this repository must reflect the latest state only.
- When changing settings, `globalState` / storage schemas, webview protocol messages, or internal APIs, **replace the old shape outright** and update all call sites directly.
- Do **not** add or keep:
  - legacy setting name fallbacks or alternative input shapes for superseded schemas,
  - storage key migrations or dual-key reads/writes,
  - deprecated message types, alias handlers, or optional fields kept only for older callers,
  - compatibility shims or fallbacks for previous versions of this extension.
