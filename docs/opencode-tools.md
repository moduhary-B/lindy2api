# OpenCode Tool Notes for Lindy2API

This document is optional background for models using Lindy2API's tool adapter.
Use it only when the compact tool signatures are not enough.

Return tool calls as JSON only:

```json
{"type":"tool_call","tool_calls":[{"name":"read","arguments":{"filePath":"ABSOLUTE_PATH"}}]}
```

Return a final answer as JSON only:

```json
{"type":"final","content":"Done."}
```

## General Rules

- Use exact tool names from the current request.
- Put all arguments inside `arguments`.
- For local file work, call tools instead of saying you lack access.
- Relative searches normally run in the client's project directory.
- For huge files, search first, then read small ranges with `offset` and `limit`.
- After a tool result, continue from the result and choose the next tool or final answer.
- Do not invent paths. Use `glob`, `grep`, or `read` on directories to discover them.

## Common Tools

### read

Reads a file or directory.

```json
{"type":"tool_call","tool_calls":[{"name":"read","arguments":{"filePath":"E:\\work\\project\\README.md"}}]}
```

For a large file:

```json
{"type":"tool_call","tool_calls":[{"name":"read","arguments":{"filePath":"E:\\work\\project\\src\\App.tsx","offset":120,"limit":160}}]}
```

### glob

Finds files by path pattern.

```json
{"type":"tool_call","tool_calls":[{"name":"glob","arguments":{"pattern":"**/*.{ts,tsx,js,jsx}"}}]}
```

### grep

Searches file contents.

```json
{"type":"tool_call","tool_calls":[{"name":"grep","arguments":{"pattern":"function\\s+App|export default App","include":"*.tsx"}}]}
```

Use `grep` before reading a very large file.

### edit

Replaces exact text in an existing file. Read the target area first. The
`oldString` must match the file exactly.

```json
{"type":"tool_call","tool_calls":[{"name":"edit","arguments":{"filePath":"E:\\work\\project\\README.md","oldString":"old text","newString":"new text"}}]}
```

### write

Writes a complete file. Use this for new files. If overwriting an existing file,
read it first unless the user explicitly asked for replacement.

```json
{"type":"tool_call","tool_calls":[{"name":"write","arguments":{"filePath":"E:\\work\\project\\notes.txt","content":"hello"}}]}
```

### bash

Runs a PowerShell command. Prefer file tools for file read/write/search. Use
`workdir` instead of `cd`.

```json
{"type":"tool_call","tool_calls":[{"name":"bash","arguments":{"command":"npm.cmd run check","description":"Runs project checks","workdir":"E:\\work\\project"}}]}
```

### webfetch

Fetches a URL. Use it for public documentation when the exact tool format is
unclear.

```json
{"type":"tool_call","tool_calls":[{"name":"webfetch","arguments":{"url":"https://raw.githubusercontent.com/OWNER/REPO/main/docs/opencode-tools.md"}}]}
```
